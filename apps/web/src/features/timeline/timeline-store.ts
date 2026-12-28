/**
 * Home timeline store — local-first community posts.
 * ---------------------------------------------------------------------------
 * Phase 1 of `docs/FREENET_SOCIAL_TIMELINE.md` ships the Home social timeline as
 * a UI-first surface: the feed renders seeded community posts plus whatever the
 * local user publishes, and everything the user writes stays on the device.
 *
 * Design:
 * - Only *user-created* posts and replies are persisted (seed posts and seed
 *   replies live in code so copy changes propagate); likes are persisted as post
 *   ids.
 * - Versioned key (`entei.timeline.v1`) and exception-safe: storage failures
 *   never throw to the caller — the in-memory feed stays usable.
 * - No network, no account, no media. Nothing leaves the browser.
 * ---------------------------------------------------------------------------
 */

import {
  isTauri,
  dbGetTimelinePosts,
  dbCreateTimelinePost,
  dbKvGet,
  dbKvSet,
  dbDeleteTimelineEntry,
  dbRollbackTombstone,
  dbListTimelineTombstones,
  dbGetWireIdMap,
  dbUpsertWireIdMap,
  dbListTimelineLikes,
  dbUpsertTimelineLike,
  dbOutboxEnqueue,
  dbOutboxList,
  dbOutboxUpdateState,
  dbOutboxRemove,
  dbOutboxCancelByTarget,
  type DbTimelinePost,
  type DbTimelineTombstoneRow,
  type DbTimelineLikeRow,
  type DbOutboxRow,
  type DbOutboxState,
} from '@/features/player/tauri-bridge';
import { ensureDatabaseMigrated } from '@/features/database/migration';
import { FREENET_MAX_MESSAGE_BYTES, truncateUtf8 } from './freenet-limits';

/** localStorage key (versioned, matches the other Entei preference stores). */
export const TIMELINE_STORAGE_KEY = 'entei.timeline.v1';

/**
 * Local row id → its signing identity id (`authorId`).
 *
 * The SQLite `timeline_posts` table has no author_id column, so this device
 * keeps the identity tag for its own rows here: a row read back from the DB
 * still carries the authorId it was written with instead of relying on the
 * feed to guess "this is me".
 */
export const TIMELINE_AUTHOR_IDS_STORAGE_KEY = 'entei.timeline.author-ids.v1';

function readLocalAuthorIdMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(TIMELINE_AUTHOR_IDS_STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const map: Record<string, string> = {};
    for (const [id, authorId] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof authorId === 'string' && authorId.length > 0) map[id] = authorId;
    }
    return map;
  } catch {
    return {};
  }
}

/** Remember the signing identity id for one local post/reply row. */
export function rememberLocalAuthorId(rowId: string, authorId: string): void {
  if (rowId.length === 0 || authorId.length === 0) return;
  try {
    const map = readLocalAuthorIdMap();
    if (map[rowId] === authorId) return;
    map[rowId] = authorId;
    localStorage.setItem(TIMELINE_AUTHOR_IDS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the row simply carries no identity tag.
  }
}

function localAuthorIdFor(
  rowId: string,
  authorIds: Readonly<Record<string, string>>,
): string | undefined {
  return authorIds[rowId];
}

/** Current schema version. Bump when the persisted shape changes. */
export const TIMELINE_SCHEMA_VERSION = 1;

/**
 * Quarantine prefix for an existing localStorage payload that cannot be parsed
 * under the current schema. The raw payload is copied here BEFORE any new
 * state is written, so a schema change / corruption never destroys it.
 */
export const TIMELINE_STORAGE_QUARANTINE_PREFIX = 'entei.timeline.v1.quarantine';

/** Parse status of the persisted localStorage payload. */
export type TimelineStorageStatus =
  | 'missing'
  | 'ok'
  | 'invalid-json'
  | 'invalid-schema'
  | 'invalid-shape';

/** Result of reading the persisted localStorage payload, with its status. */
export interface TimelineStorageReadResult {
  status: TimelineStorageStatus;
  state: TimelineState;
  /** Raw payload that failed to parse (for quarantine), when present. */
  raw?: string;
}

/**
 * Composer budget for one post or reply, in **UTF-8 bytes**
 * (docs/FREENET_SOCIAL_TIMELINE.md §2.2.3).
 *
 * This is the contract's own `message` cap, not a separate number: a post the
 * composer accepts is exactly the post every peer stores. The old rule counted
 * CHARACTERS, so 360 Japanese characters (1,080 bytes) passed the composer and
 * arrived at the network cut to 120 characters — the author's text silently
 * lost two thirds of itself while the local feed kept it whole.
 */
export const TIMELINE_POST_MAX_BYTES = FREENET_MAX_MESSAGE_BYTES;

/** A post or comment author as rendered in the feed. */
export interface TimelineAuthor {
  name: string;
  handle: string;
  /** Bundled `/avatars/N.webp` path or a processed image data URL. */
  avatar: string;
}

export interface TimelinePost {
  id: string;
  authorName: string;
  authorHandle: string;
  /**
   * The author's Freenet identity id (base58 key-set id, docs §10.3), when this
   * post carries one. Remote posts always do; local posts do when the device
   * has an unlocked identity at publish time. It is what tells "my own post
   * echoing back" from "someone else wrote the same text" (`mergeFeedPosts`).
   */
  authorId?: string;
  /** Bundled `/avatars/N.webp` path or a processed image data URL. */
  avatar: string;
  message: string;
  /** Creation time in epoch milliseconds. */
  createdAt: number;
  /**
   * Parent post's canonical id when this is a reply (v3 timeline contract).
   * Absent for top-level posts and for local-only rows.
   */
  parentId?: string;
  /**
   * Canonical wire id bound to this local post once it was signed for the v3
   * contract. Absent until the record is published.
   */
  wireId?: string;
  /**
   * Per-post comment opt-in carried from the wire (`comments_enabled`).
   * Absent = false (old local rows and pre-flag posts).
   */
  commentsEnabled?: boolean;
  /**
   * Raw wire `handle` as signed by the author (trimmed/converted only into
   * `authorHandle` for display). Present so `postWins` can mirror the
   * contract's total order exactly (the contract compares the raw wire
   * handle, not the display-normalized `@handle`). Absent for local rows.
   */
  wireHandle?: string;
  /**
   * Wire signature / pubkey of a post that arrived over Freenet. Present so
   * `postWins` can mirror the contract's total order exactly (same-id records
   * that differ only in `handle`/`sig` still converge deterministically).
   * Absent for local rows.
   */
  sig?: string;
  pubkey?: string;
}

/** A reply on a post's detail view (phase 1.5 comments thread). */
export interface TimelineComment {
  id: string;
  /** Id of the post this reply belongs to. */
  postId: string;
  author: TimelineAuthor;
  text: string;
  /** Creation time in epoch milliseconds. */
  createdAt: number;
  /** Signing identity id once the reply was signed for the v3 contract. */
  authorId?: string;
  /** Canonical wire id of the signed reply post (`post.parent = parent id`). */
  wireId?: string;
  /** Wire signature / pubkey of a reply that arrived over Freenet. */
  sig?: string;
  pubkey?: string;
  /**
   * Inline parent snapshot carried by a daily `reply` record. Keeps a thread
   * self-contained even when the parent record is not loaded (other day /
   * absent). `postId`/author display fields still come from the reply record.
   */
  replyToCopy?: {
    id: string;
    author: string;
    name: string;
    handle: string;
    message: string;
    created_at: number;
  };
}

export interface TimelineState {
  schemaVersion: typeof TIMELINE_SCHEMA_VERSION;
  /** Posts created on this device, newest first. */
  posts: TimelinePost[];
  /** Ids of posts the user liked (seeds and local posts alike). */
  likedIds: string[];
  /** Replies written on this device, oldest first per post. */
  comments: TimelineComment[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Timestamp base for the seeded feed, captured once per page load. */
const SEED_BASE = Date.now();

/**
 * Seed posts / seed likes / seed replies are DEVELOPMENT DATA ONLY.
 *
 * They keep the browser dev feed alive; the shipped Tauri app (desktop AND
 * Android) runs on the real Freenet network and never shows them.
 * `timelineSeedsEnabled()` is the single switch every seed-aware helper
 * consults.
 *
 * True only outside Tauri (plain browser dev). Android is Tauri too (Rule
 * #2694) and shares the desktop Freenet runtime, so it gets the real feed.
 */
export function timelineSeedsEnabled(): boolean {
  return !isTauri();
}

/**
 * Seeded community posts so the feed is alive on first load. Timestamps are
 * relative to page load, so the feed never shows a stale "3 years ago".
 */
export const TIMELINE_SEED_POSTS: readonly TimelinePost[] = [
  {
    id: 'seed-1',
    authorName: 'Kitsune-A9K2',
    authorHandle: '@kitsune_a9k2',
    avatar: '/avatars/3.webp',
    message:
      '「葬送のフリーレン」1話を字幕なしで通しで観た。まだ7割くらいしか拾えないけど、先週より確実に聞こえる単語が増えてる気がする。',
    createdAt: SEED_BASE - 4 * MINUTE,
    // Bundled demo posts accept replies (old wire posts default to closed).
    commentsEnabled: true,
  },
  {
    id: 'seed-2',
    authorName: 'Yuki-H2M8',
    authorHandle: '@yuki_h2m8',
    avatar: '/avatars/7.webp',
    message:
      '今日の採掘：たった今 Anki に放り込んだ「手を焼く」が、次のエピソードで早速出てきた。こういう瞬間が一番うれしい。',
    createdAt: SEED_BASE - 38 * MINUTE,
    commentsEnabled: true,
  },
  {
    id: 'seed-3',
    authorName: 'Sora-T4P1',
    authorHandle: '@sora_t4p1',
    avatar: '/avatars/11.webp',
    message:
      '通勤中の音声イマージョン、30分だけでも1か月続けたら耳が変わる。地味だけど一番コスパがいい学習法だと思う。',
    createdAt: SEED_BASE - 3 * HOUR,
    commentsEnabled: true,
  },
  {
    id: 'seed-4',
    authorName: 'Ren-K7C5',
    authorHandle: '@ren_k7c5',
    avatar: '/avatars/14.webp',
    message:
      'Nadeshiko で例文を探すと、自分では絶対に選ばない言い回しに出会える。i+1 の幅が広がる感じがして好き。',
    createdAt: SEED_BASE - 2 * DAY,
    commentsEnabled: true,
  },
];

/**
 * Baseline like counts for the seeded posts, so the feed shows plausible
 * engagement instead of a wall of zeroes. Only the *seeds* carry a baseline:
 * a post written on this device starts at 0 and grows by the user's own like.
 */
export const TIMELINE_SEED_LIKE_COUNTS: Readonly<Record<string, number>> = {
  'seed-1': 5,
  'seed-2': 12,
  'seed-3': 42,
  'seed-4': 8,
};

/**
 * Seeded replies so the thread views feel alive on first load. Timestamps are
 * relative to page load, like the seed posts, so a thread never shows a stale
 * "2 years ago" on a reply either.
 */
export const TIMELINE_SEED_COMMENTS: readonly TimelineComment[] = [
  {
    id: 'seed-c1',
    postId: 'seed-1',
    author: { name: 'Yuki-H2M8', handle: '@yuki_h2m8', avatar: '/avatars/7.webp' },
    text: '7割拾えてたら十分すごい！フリーレンは話す速度がわりとゆっくりなので、通しで観るのは正解だと思う。',
    createdAt: SEED_BASE - 3 * MINUTE,
  },
  {
    id: 'seed-c2',
    postId: 'seed-1',
    author: { name: 'Ren-K7C5', handle: '@ren_k7c5', avatar: '/avatars/14.webp' },
    text: '同じ話を字幕あり→なしで2周すると、2周目で一気に聞こえる量が増える気がします。',
    createdAt: SEED_BASE - 2 * MINUTE,
  },
  {
    id: 'seed-c3',
    postId: 'seed-2',
    author: { name: 'Sora-T4P1', handle: '@sora_t4p1', avatar: '/avatars/11.webp' },
    text: '採掘した表現が翌話で出てくるの、本当に嬉しいですよね。脳が「必要だ」と判定した証拠。',
    createdAt: SEED_BASE - 30 * MINUTE,
  },
  {
    id: 'seed-c4',
    postId: 'seed-2',
    author: { name: 'Kitsune-A9K2', handle: '@kitsune_a9k2', avatar: '/avatars/3.webp' },
    text: '「手を焼く」いい表現ですね。自分も次の視聴で意識して拾ってみます。',
    createdAt: SEED_BASE - 20 * MINUTE,
  },
  {
    id: 'seed-c5',
    postId: 'seed-3',
    author: { name: 'Ren-K7C5', handle: '@ren_k7c5', avatar: '/avatars/14.webp' },
    text: '通勤イマージョン、継続のハードルが低いのが強いですよね。自分は駅までの往復だけやってます。',
    createdAt: SEED_BASE - 2 * HOUR,
  },
  {
    id: 'seed-c6',
    postId: 'seed-4',
    author: { name: 'Yuki-H2M8', handle: '@yuki_h2m8', avatar: '/avatars/7.webp' },
    text: 'Nadeshiko の例文は語彙の幅が広がるので、採掘前の下見にちょうどいいですよね。',
    createdAt: SEED_BASE - 1 * DAY,
  },
];

export const EMPTY_TIMELINE_STATE: TimelineState = {
  schemaVersion: TIMELINE_SCHEMA_VERSION,
  posts: [],
  likedIds: [],
  comments: [],
};

function isTimelinePost(value: unknown): value is TimelinePost {
  if (typeof value !== 'object' || value === null) return false;
  const post = value as Record<string, unknown>;
  return (
    typeof post.id === 'string' &&
    post.id.length > 0 &&
    typeof post.authorName === 'string' &&
    typeof post.authorHandle === 'string' &&
    typeof post.avatar === 'string' &&
    typeof post.message === 'string' &&
    typeof post.createdAt === 'number' &&
    Number.isFinite(post.createdAt)
  );
}

function isTimelineAuthor(value: unknown): value is TimelineAuthor {
  if (typeof value !== 'object' || value === null) return false;
  const author = value as Record<string, unknown>;
  return (
    typeof author.name === 'string' &&
    typeof author.handle === 'string' &&
    typeof author.avatar === 'string'
  );
}

function isTimelineComment(value: unknown): value is TimelineComment {
  if (typeof value !== 'object' || value === null) return false;
  const comment = value as Record<string, unknown>;
  return (
    typeof comment.id === 'string' &&
    comment.id.length > 0 &&
    typeof comment.postId === 'string' &&
    comment.postId.length > 0 &&
    isTimelineAuthor(comment.author) &&
    typeof comment.text === 'string' &&
    comment.text.length > 0 &&
    typeof comment.createdAt === 'number' &&
    Number.isFinite(comment.createdAt)
  );
}

function optionalStringField(
  source: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseTimelineState(value: unknown): TimelineState | null {
  if (typeof value !== 'object' || value === null) return null;
  const state = value as Record<string, unknown>;
  if (state.schemaVersion !== TIMELINE_SCHEMA_VERSION) return null;
  if (!Array.isArray(state.posts) || !Array.isArray(state.likedIds)) {
    return null;
  }
  // Resilient: a single corrupted post must not discard the whole feed. Posts
  // are re-clamped to the byte budget instead of being rejected for size: the
  // budget used to be counted in characters, so a feed written under the old
  // rule can hold text that is over budget today — that is a limit change, not
  // a reason to throw away the user's own post. Optional fields are validated
  // too: a non-string value is dropped instead of leaking into the state.
  const posts = state.posts.filter(isTimelinePost).map((post) => {
    const raw = post as unknown as Record<string, unknown>;
    const authorId = optionalStringField(raw, 'authorId');
    const wireId = optionalStringField(raw, 'wireId');
    const parentId = optionalStringField(raw, 'parentId');
    const commentsEnabled =
      typeof raw.commentsEnabled === 'boolean' ? raw.commentsEnabled : undefined;
    const sig = optionalStringField(raw, 'sig');
    const pubkey = optionalStringField(raw, 'pubkey');
    const wireHandle = optionalStringField(raw, 'wireHandle');
    return {
      id: post.id,
      authorName: post.authorName,
      authorHandle: post.authorHandle,
      avatar: post.avatar,
      message: clampTimelineMessage(post.message),
      createdAt: post.createdAt,
      ...(authorId !== undefined ? { authorId } : {}),
      ...(wireId !== undefined ? { wireId } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(commentsEnabled !== undefined ? { commentsEnabled } : {}),
      ...(sig !== undefined ? { sig } : {}),
      ...(pubkey !== undefined ? { pubkey } : {}),
      ...(wireHandle !== undefined ? { wireHandle } : {}),
    };
  });
  const likedIds = state.likedIds.filter(
    (id): id is string => typeof id === 'string',
  );
  // `comments` joined the schema in phase 1.5; a payload written before it
  // existed is still valid and simply has no replies yet.
  const comments = Array.isArray(state.comments)
    ? state.comments.filter(isTimelineComment).map((comment) => {
        const raw = comment as unknown as Record<string, unknown>;
        const authorId = optionalStringField(raw, 'authorId');
        const wireId = optionalStringField(raw, 'wireId');
        const sig = optionalStringField(raw, 'sig');
        const pubkey = optionalStringField(raw, 'pubkey');
        return {
          id: comment.id,
          postId: comment.postId,
          author: {
            name: comment.author.name,
            handle: comment.author.handle,
            avatar: comment.author.avatar,
          },
          text: clampTimelineComment(comment.text),
          createdAt: comment.createdAt,
          ...(authorId !== undefined ? { authorId } : {}),
          ...(wireId !== undefined ? { wireId } : {}),
          ...(sig !== undefined ? { sig } : {}),
          ...(pubkey !== undefined ? { pubkey } : {}),
        };
      })
    : [];
  return {
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    posts,
    likedIds,
    comments,
  };
}

/** Fresh empty state (a new object each call, so callers cannot share it). */
function emptyTimelineState(): TimelineState {
  return { schemaVersion: TIMELINE_SCHEMA_VERSION, posts: [], likedIds: [], comments: [] };
}

/**
 * Parse one persisted payload while keeping WHY it failed (missing vs corrupt
 * JSON vs unknown schema vs wrong shape). Callers can then distinguish "truly
 * nothing stored" from "existing data we must not overwrite".
 */
function parseStoredTimeline(raw: string | null): TimelineStorageReadResult {
  if (raw === null) {
    return { status: 'missing', state: emptyTimelineState() };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch {
    return { status: 'invalid-json', state: emptyTimelineState(), raw };
  }
  if (typeof parsedJson !== 'object' || parsedJson === null) {
    return { status: 'invalid-shape', state: emptyTimelineState(), raw };
  }
  const record = parsedJson as Record<string, unknown>;
  if (record.schemaVersion !== TIMELINE_SCHEMA_VERSION) {
    return { status: 'invalid-schema', state: emptyTimelineState(), raw };
  }
  const state = parseTimelineState(parsedJson);
  if (state === null) {
    return { status: 'invalid-shape', state: emptyTimelineState(), raw };
  }
  return { status: 'ok', state };
}

/** Read the persisted timeline state together with its parse status. */
export function readTimelineStateDetailed(): TimelineStorageReadResult {
  try {
    const raw = localStorage.getItem(TIMELINE_STORAGE_KEY);
    return parseStoredTimeline(raw);
  } catch {
    // Storage itself is unavailable: treat as missing (nothing to protect).
    return { status: 'missing', state: emptyTimelineState() };
  }
}

/** Read the persisted timeline state; falls back to empty on any failure. */
export function readTimelineState(): TimelineState {
  return readTimelineStateDetailed().state;
}

/** Copy an unparseable raw payload to a quarantine key before any overwrite. */
function quarantineTimelineRaw(raw: string): void {
  try {
    const key = `${TIMELINE_STORAGE_QUARANTINE_PREFIX}.${Date.now()}`;
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, raw);
    } else {
      localStorage.setItem(`${key}.${Math.random().toString(36).slice(2, 8)}`, raw);
    }
  } catch {
    // Best effort: refusing the write already preserves the original payload.
  }
}

/**
 * Set while a desktop SQLite load failed; writes are refused until a load
 * succeeds again so an empty in-memory state can never overwrite stored data.
 */
let timelineReadFailed = false;

/** True while the last desktop load failed (writes are refused fail-closed). */
export function isTimelineReadFailed(): boolean {
  return timelineReadFailed;
}

/** Marker for tests: reset the desktop read-failure latch. */
export function resetTimelineReadFailedForTest(): void {
  timelineReadFailed = false;
  likedIdsCorrupt = false;
  lastGoodDesktopState = null;
}

/**
 * Persist the timeline state. Fail-closed:
 * - an existing payload that cannot be parsed under the current schema is NOT
 *   overwritten (the raw copy is quarantined first, then the write is refused);
 * - while a desktop read failure is active, writing is refused.
 * Returns `true` when the state was actually written.
 */
export function writeTimelineState(state: TimelineState): boolean {
  const parsed = parseTimelineState(state);
  if (parsed === null) return false;
  if (timelineReadFailed) return false;
  try {
    const existing = readTimelineStateDetailed();
    if (existing.status !== 'missing' && existing.status !== 'ok') {
      if (existing.raw !== undefined) quarantineTimelineRaw(existing.raw);
      return false;
    }
    localStorage.setItem(TIMELINE_STORAGE_KEY, JSON.stringify(parsed));
    return true;
  } catch {
    // Storage may be unavailable or full; keep the in-memory feed usable.
    return false;
  }
}

/** Trim and clamp a draft message to the post byte budget. */
export function clampTimelineMessage(value: string): string {
  return truncateUtf8(value.trim(), TIMELINE_POST_MAX_BYTES);
}

/**
 * Clamp a draft as it is being typed: same byte budget, no trim.
 *
 * The composer's `maxLength` attribute can only count characters, so a
 * paste or an IME commit of Japanese text can blow the byte budget while the
 * character count still looks legal. `truncateUtf8` cuts whole code points, so
 * this never leaves half a surrogate behind.
 */
export function clampTimelineDraft(value: string): string {
  return truncateUtf8(value, TIMELINE_POST_MAX_BYTES);
}

/** Trim and clamp a reply draft to the same limit as a post. */
export function clampTimelineComment(value: string): string {
  return clampTimelineMessage(value);
}

let postCounter = 0;
let commentCounter = 0;

/** Build a new local reply for `postId`, or null when the draft is empty. */
export function createTimelineComment(
  postId: string,
  text: string,
  author: TimelineAuthor & { authorId?: string },
  now: number = Date.now(),
): TimelineComment | null {
  const body = clampTimelineComment(text);
  if (body.length === 0) return null;
  commentCounter += 1;
  return {
    id: `reply-${now.toString(36)}-${commentCounter}`,
    postId,
    author: { name: author.name, handle: author.handle, avatar: author.avatar },
    text: body,
    createdAt: now,
    ...(author.authorId !== undefined && author.authorId.length > 0
      ? { authorId: author.authorId }
      : {}),
  };
}

/**
 * Compact metric label for the action counts: `0` renders nothing (an empty
 * label keeps the action row quiet), 1–999 renders the number, thousands and
 * millions collapse to one decimal with `K` / `M` and a stripped `.0`.
 */
export function formatMetricCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  const compact = (value: number): string =>
    value.toFixed(1).replace(/\.0$/, '');
  if (count < 1_000) return String(Math.round(count));
  const thousands = count / 1_000;
  // `999_999` rounds to `1000.0K`, which reads as a broken label; it rolls
  // over to `1M` instead.
  if (thousands < 999.95) return `${compact(thousands)}K`;
  return `${compact(count / 1_000_000)}M`;
}

/** Build a new local post from the composer draft and the device profile. */
export function createTimelinePost(
  message: string,
  author: { name: string; handle: string; avatar: string; authorId?: string },
  now: number = Date.now(),
): TimelinePost | null {
  const text = clampTimelineMessage(message);
  if (text.length === 0) return null;
  postCounter += 1;
  return {
    id: `local-${now.toString(36)}-${postCounter}`,
    authorName: author.name,
    authorHandle: author.handle,
    authorId:
      author.authorId !== undefined && author.authorId.length > 0
        ? author.authorId
        : undefined,
    avatar: author.avatar,
    message: text,
    createdAt: now,
    // The daily contract has no comments field; locally created posts are
    // open for comments by default.
    commentsEnabled: true,
  };
}

/**
 * Union two post lists by id. `primary` wins on conflict, so a local write is
 * never replaced by an older copy of the same post. Shared with
 * `freenet-timeline.ts`, which merges remote posts into the rendered feed.
 */
export function mergePostsById(
  primary: readonly TimelinePost[],
  secondary: readonly TimelinePost[],
): TimelinePost[] {
  const byId = new Map<string, TimelinePost>();
  for (const post of secondary) byId.set(post.id, post);
  for (const post of primary) byId.set(post.id, post);
  return [...byId.values()];
}

/**
 * Merge seed posts with local posts, newest first.
 *
 * The feed order is *always* strictly sorted by `createdAt` descending, so a
 * post written on this device slots in by its real timestamp instead of by
 * array position (a device post from yesterday belongs below today's seeds).
 * `Array.prototype.sort` is stable, so posts that share a timestamp keep their
 * insertion order — local posts first, seeds after.
 */
export function mergeTimelinePosts(
  localPosts: readonly TimelinePost[],
): TimelinePost[] {
  const seeds = timelineSeedsEnabled() ? TIMELINE_SEED_POSTS : [];
  return [...localPosts, ...seeds].sort(
    (a, b) => b.createdAt - a.createdAt,
  );
}

const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function relativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  const cached = relativeTimeFormatters.get(locale);
  if (cached !== undefined) return cached;
  const formatter = new Intl.RelativeTimeFormat(locale, {
    numeric: 'auto',
    style: 'narrow',
  });
  relativeTimeFormatters.set(locale, formatter);
  return formatter;
}

/**
 * Localized "time ago" label via the platform `Intl.RelativeTimeFormat`, so no
 * translation keys are needed for the unit names.
 */
export function formatRelativeTime(
  createdAt: number,
  now: number,
  locale: string,
): string {
  const diff = createdAt - now;
  const abs = Math.abs(diff);
  let formatter: Intl.RelativeTimeFormat;
  try {
    formatter = relativeTimeFormatter(locale);
  } catch {
    formatter = relativeTimeFormatter('id');
  }

  if (abs < MINUTE) return formatter.format(0, 'second');
  if (abs < HOUR) return formatter.format(Math.round(diff / MINUTE), 'minute');
  if (abs < DAY) return formatter.format(Math.round(diff / HOUR), 'hour');
  return formatter.format(Math.round(diff / DAY), 'day');
}

/* ------------------------------------------------------------------------ */
/* SQLite backend (desktop Tauri)                                           */
/* ------------------------------------------------------------------------ */
/*
 * On desktop the embedded SQLite database is the source of truth for the
 * *user-created* timeline. The split, decided in design review, is:
 * - user posts and replies live in `timeline_posts` (a reply is a post with a
 *   `parentId`; the plugin bumps the parent's `reply_count`); replies to remote
 *   (canonical-id) posts have no local row to satisfy the `parent_id` FK and
 *   live in the local-storage comments instead, merged on load;
 * - the v3 LikeSet on the timeline contract is the authority for likes; the
 *   old key/value liked-id array under `timeline:likedIds` is kept only as the
 *   migration/fallback source for seeds, unpublished local posts and offline
 *   presses;
 * - seed posts and seed replies stay in code (see the constants above, dev-only
 *   via `timelineSeedsEnabled()`) and are merged into the feed at render, so
 *   their relative "time ago" labels keep refreshing on every page load. The
 *   shipped desktop app hides them (it runs on the real Freenet network).
 *
 * The browser build (no Tauri runtime) keeps the localStorage path unchanged.
 */

/** Key/value store key holding the JSON array of liked post ids. */
const LIKED_IDS_KV_KEY = 'timeline:likedIds';

/** localStorage key mapping local post ids → canonical Freenet post ids. */
export const CANONICAL_ID_MAP_KEY = 'entei.timeline.canonical-ids.v1';

/**
 * Read the local-id → canonical-post-id map (fail-soft, empty when absent).
 * The local SQLite row keeps its own id, while v3 replies and LikeSets address
 * posts by their canonical id, so the mapping bridges the two.
 */
export function readCanonicalIdMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CANONICAL_ID_MAP_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.length > 0 && typeof value === 'string' && value.length > 0) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Load the local-id → canonical-post-id map across both stores (SQLite
 * `wire_id_map` wins over localStorage). On Tauri the SQLite table is the
 * durable copy, so a cleared localStorage still restores every mapping; in the
 * browser / if SQLite is unavailable the localStorage map is returned. The
 * Rust `get_wire_id_map` command caps its reply at 1000 rows, so we request
 * that upper bound explicitly instead of the 100-row default.
 */
export async function loadCanonicalIdMap(): Promise<Record<string, string>> {
  const local = readCanonicalIdMap();
  if (!isTauri()) return local;
  try {
    const rows = await dbGetWireIdMap(1000);
    const merged: Record<string, string> = { ...local };
    for (const row of rows) {
      if (row.localId.length > 0 && row.wireId.length > 0) {
        merged[row.localId] = row.wireId;
      }
    }
    return merged;
  } catch {
    return local;
  }
}

/** Persist one local-id → canonical-post-id mapping (fail-soft). */
export function rememberCanonicalId(
  localId: string,
  canonicalId: string,
  authorId?: string,
): void {
  if (localId.length === 0 || canonicalId.length === 0 || localId === canonicalId) {
    return;
  }
  try {
    const current = readCanonicalIdMap();
    if (current[localId] !== canonicalId) {
      current[localId] = canonicalId;
      localStorage.setItem(CANONICAL_ID_MAP_KEY, JSON.stringify(current));
    }
  } catch {
    // Storage unavailable/full: the mapping is only an optimisation.
  }
  if (isTauri()) {
    void Promise.resolve()
      .then(() => dbUpsertWireIdMap(localId, canonicalId, authorId))
      .catch(() => {
        // SQLite unavailable: localStorage still carries the mapping.
      });
  }
}

/**
 * localStorage key holding the ids this device deleted (local tombstones).
 *
 * A delete record is append-only on the daily contract, so the network state
 * converges to "target gone" on its own. This device-local list closes the gap
 * before that marker round-trips (offline, queued publish, a reload right after
 * the press): the feed and thread hide any id listed here, so a deleted post or
 * reply never flashes back. Both the local row id and its canonical wire id are
 * listed when they differ.
 */
export const TIMELINE_DELETED_IDS_KEY = 'entei.timeline.deleted-ids.v1';

/** Read the device-local deleted ids (fail-soft, empty when absent). */
export function readDeletedTimelineIds(): string[] {
  try {
    const raw = localStorage.getItem(TIMELINE_DELETED_IDS_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
      seen.add(item);
      ids.push(item);
    }
    return ids;
  } catch {
    return [];
  }
}

/** Replace the device-local deleted ids (fail-soft). */
export function writeDeletedTimelineIds(ids: readonly string[]): void {
  try {
    localStorage.setItem(TIMELINE_DELETED_IDS_KEY, JSON.stringify([...new Set(ids)]));
  } catch {
    // Storage unavailable/full: the deletion still applies for this session.
  }
}

/**
 * Read the device deleted ids, merging the SQLite `timeline_tombstones` ledger
 * with the localStorage fallback. SQLite is authoritative and comes first;
 * localStorage-only ids (older browsers / pre-migration rows) are appended so
 * no tombstone is lost. On Tauri a SQLite read failure rejects so the caller
 * can fail closed rather than treating the ledger as empty.
 */
export async function loadDeletedTimelineIds(): Promise<string[]> {
  const local = readDeletedTimelineIds();
  if (!isTauri()) return local;
  const rows = await dbListTimelineTombstones();
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined): void => {
    if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const row of rows) {
    push(row.recordId);
    push(row.wireId);
  }
  for (const id of local) push(id);
  return out;
}

/**
 * Delete one local post or reply in SQLite (soft-delete + tombstone + cancel
 * unsent outbox rows in one transaction) and mirror the tombstone ids into the
 * localStorage list so the existing UI filter keeps hiding the row. Rejects on
 * a SQLite failure so the caller can roll back instead of faking success.
 */
export async function deleteLocalTimelineEntry(input: {
  recordId: string;
  wireId?: string | null;
  authorId: string;
  deletedAt?: number;
}): Promise<DbTimelineTombstoneRow> {
  if (!isTauri()) throw new Error('tauri runtime unavailable');
  const row = await dbDeleteTimelineEntry(input);
  const current = readDeletedTimelineIds();
  const next = [...current];
  for (const id of [row.recordId, row.wireId]) {
    if (typeof id === 'string' && id.length > 0 && !next.includes(id)) {
      next.push(id);
    }
  }
  if (next.length !== current.length) writeDeletedTimelineIds(next);
  return row;
}

/**
 * Roll back an unpublished tombstone (explicit network rejection). Returns
 * `true` when the tombstone was removed, and drops both its record id and its
 * wire id from the local deleted-id list so the row reappears immediately.
 * When `wireId` is not supplied it is looked up from the tombstone ledger
 * BEFORE the rollback deletes the row.
 */
export async function rollbackLocalTimelineTombstone(
  recordId: string,
  authorId: string,
  wireId?: string | null,
): Promise<boolean> {
  if (!isTauri()) return false;
  let resolvedWireId = wireId ?? null;
  if (resolvedWireId === null) {
    try {
      const rows = await dbListTimelineTombstones(authorId);
      const match = rows.find((row) => row.recordId === recordId);
      resolvedWireId = match?.wireId ?? null;
    } catch {
      // Ledger unreadable: still attempt the rollback and remove recordId.
    }
  }
  const rolledBack = await dbRollbackTombstone(recordId, authorId);
  if (rolledBack) {
    const current = readDeletedTimelineIds();
    const idsToDrop = new Set<string>([recordId]);
    if (resolvedWireId !== null && resolvedWireId.length > 0) {
      idsToDrop.add(resolvedWireId);
    }
    const next = current.filter((id) => !idsToDrop.has(id));
    if (next.length !== current.length) writeDeletedTimelineIds(next);
  }
  return rolledBack;
}

/**
 * Upsert one reply into the local-storage timeline state without touching the
 * other collections. Used on Tauri where replies to remote posts live only in
 * localStorage (no SQLite row exists for the remote parent) and to enrich a
 * local reply with its signed wire id.
 */
export function upsertLocalTimelineComment(comment: TimelineComment): void {
  const state = readTimelineState();
  const byId = new Map<string, TimelineComment>();
  for (const item of state.comments) byId.set(item.id, item);
  byId.set(comment.id, comment);
  writeTimelineState({ ...state, comments: [...byId.values()] });
}

/**
 * Replace the desktop liked-id array (legacy/v3 migration cleanup). Returns
 * `false` outside Tauri, when the write failed, or while the KV value is
 * quarantined as corrupt (so a partial/empty list can never erase likes).
 */
export async function writeLikedIdsDb(ids: readonly string[]): Promise<boolean> {
  if (!isTauri()) return false;
  if (likedIdsCorrupt || timelineReadFailed) return false;
  try {
    await dbKvSet(LIKED_IDS_KV_KEY, JSON.stringify([...ids]));
    return true;
  } catch {
    return false;
  }
}

/**
 * Quarantine prefix for a corrupt `timeline:likedIds` KV value. The raw payload
 * is copied here before the load fails closed, so a later repair never loses
 * the evidence.
 */
export const TIMELINE_LIKED_IDS_QUARANTINE_PREFIX =
  'entei.timeline.liked-ids.quarantine';

/** Set when the `timeline:likedIds` KV value could not be parsed. */
let likedIdsCorrupt = false;

/** True while the last load found a corrupt `timeline:likedIds` payload. */
export function isTimelineLikedIdsCorrupt(): boolean {
  return likedIdsCorrupt;
}

async function quarantineLikedIdsRaw(raw: string): Promise<void> {
  try {
    await dbKvSet(`${TIMELINE_LIKED_IDS_QUARANTINE_PREFIX}.${Date.now()}`, raw);
  } catch {
    // Best effort: refusing the load already keeps the corrupt payload intact.
  }
}

/**
 * Read the normalized liked wire ids from `timeline_likes` (optionally scoped
 * to one author). Rejects on a SQLite failure so the caller can fail closed.
 */
export async function loadLikedIdsFromTimelineLikes(
  authorId?: string,
): Promise<string[]> {
  if (!isTauri()) return [];
  const rows = await dbListTimelineLikes(
    authorId === undefined ? {} : { authorId },
  );
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.targetWireId.length > 0 && !seen.has(row.targetWireId)) {
      seen.add(row.targetWireId);
      out.push(row.targetWireId);
    }
  }
  return out;
}

/** Upsert one normalized like into `timeline_likes` (Tauri only, fail-soft). */
export async function rememberTimelineLike(input: {
  targetWireId: string;
  authorId: string;
  createdAt?: number;
}): Promise<DbTimelineLikeRow | null> {
  if (!isTauri()) return null;
  try {
    return await dbUpsertTimelineLike(input);
  } catch {
    return null;
  }
}

/** SQLite post row → the web feed's post shape. */
function dbRowToWebPost(
  row: DbTimelinePost,
  authorIds: Readonly<Record<string, string>>,
): TimelinePost {
  const authorId = row.authorId ?? localAuthorIdFor(row.id, authorIds);
  const wireId = row.wireId ?? undefined;
  return {
    id: row.id,
    authorName: row.authorName,
    authorHandle: row.authorHandle,
    ...(authorId !== undefined && authorId !== null && authorId.length > 0
      ? { authorId }
      : {}),
    ...(wireId !== undefined && wireId !== null && wireId.length > 0
      ? { wireId }
      : {}),
    avatar: row.authorAvatar,
    message: row.content,
    createdAt: row.createdAt,
    ...(row.parentId !== null && row.parentId !== undefined && row.parentId.length > 0
      ? { parentId: row.parentId }
      : {}),
    // The SQLite column defaults to open (1), but a wire post may opt out;
    // preserve the DB value instead of hard-coding `true`.
    commentsEnabled: row.commentsEnabled ?? true,
  };
}

/** SQLite reply row → the web feed's comment shape. */
function dbRowToWebComment(
  row: DbTimelinePost,
  authorIds: Readonly<Record<string, string>>,
): TimelineComment {
  const authorId = row.authorId ?? localAuthorIdFor(row.id, authorIds);
  const wireId = row.wireId ?? undefined;
  return {
    id: row.id,
    postId: row.parentId ?? '',
    author: {
      name: row.authorName,
      handle: row.authorHandle,
      avatar: row.authorAvatar,
    },
    text: row.content,
    createdAt: row.createdAt,
    ...(authorId !== undefined && authorId !== null && authorId.length > 0
      ? { authorId }
      : {}),
    ...(wireId !== undefined && wireId !== null && wireId.length > 0
      ? { wireId }
      : {}),
  };
}

/**
 * Read the liked-id array from the KV store and merge the normalized
 * `timeline_likes` table. When `authorId` is supplied the normalized read is
 * scoped to that author so other identities' likes never leak into the list.
 * A corrupt KV value is quarantined and fails closed (throws) instead of
 * silently returning `[]`, which a later write would turn into total loss.
 */
export async function loadLikedIds(authorId?: string): Promise<string[]> {
  const raw = await dbKvGet(LIKED_IDS_KV_KEY);
  let legacy: string[] = [];
  if (raw !== null && raw !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await quarantineLikedIdsRaw(raw);
      likedIdsCorrupt = true;
      throw new Error('timeline:likedIds value is corrupt');
    }
    if (!Array.isArray(parsed)) {
      await quarantineLikedIdsRaw(raw);
      likedIdsCorrupt = true;
      throw new Error('timeline:likedIds value is not an array');
    }
    legacy = parsed.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
  }
  const normalized = await loadLikedIdsFromTimelineLikes(authorId);
  const merged = new Set<string>(legacy);
  for (const id of normalized) merged.add(id);
  return [...merged];
}

/** Last successfully loaded desktop state (memory only, never persisted). */
let lastGoodDesktopState: TimelineState | null = null;

/** Outcome of one timeline load: distinguishes "loaded" from "read failed". */
export type TimelineLoadResult =
  | { ok: true; state: TimelineState }
  | { ok: false; state: null; error: string };

/** Page size for the keyset post/reply loader (matches the Rust clamp upper bound). */
export const TIMELINE_POSTS_PAGE_LIMIT = 200;

/** Options for one keyset page read of `timeline_posts`. */
export interface TimelinePostsPageOptions {
  beforeCreatedAt?: number;
  beforeId?: string;
  limit?: number;
  parentId?: string | null;
}

/**
 * Read one keyset page of live timeline posts (newest-first for top-level,
 * oldest-first for replies). Outside Tauri there is no SQLite table and it
 * resolves to an empty page.
 */
export async function loadTimelinePostsPage(
  opts: TimelinePostsPageOptions = {},
): Promise<DbTimelinePost[]> {
  if (!isTauri()) return [];
  return dbGetTimelinePosts({
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.parentId !== undefined && opts.parentId !== null
      ? { parentId: opts.parentId }
      : {}),
    ...(opts.beforeCreatedAt !== undefined
      ? { beforeCreatedAt: opts.beforeCreatedAt }
      : {}),
    ...(opts.beforeId !== undefined ? { beforeId: opts.beforeId } : {}),
  });
}

/**
 * Walk every keyset page for one parent (or top-level when `parentId` is null)
 * so a first load is never silently truncated at one page. A page that yields
 * no new ids ends the walk, which also protects against a backend that ignores
 * the cursor.
 */
async function loadAllTimelinePosts(
  parentId: string | null,
): Promise<DbTimelinePost[]> {
  const collected: DbTimelinePost[] = [];
  const seen = new Set<string>();
  let beforeCreatedAt: number | undefined;
  let beforeId: string | undefined;
  for (;;) {
    const page = await loadTimelinePostsPage({
      parentId,
      limit: TIMELINE_POSTS_PAGE_LIMIT,
      ...(beforeCreatedAt !== undefined ? { beforeCreatedAt } : {}),
      ...(beforeId !== undefined ? { beforeId } : {}),
    });
    let added = 0;
    for (const row of page) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      collected.push(row);
      added += 1;
    }
    if (page.length < TIMELINE_POSTS_PAGE_LIMIT || added === 0) break;
    const last = page[page.length - 1]!;
    beforeCreatedAt = last.createdAt;
    beforeId = last.id;
  }
  return collected;
}

/**
 * Load the local replies hanging off a set of parent ids (remote canonical
 * post ids included) directly from SQLite, walking every keyset page per
 * parent. Outside Tauri there is no SQLite table and it resolves to `[]`.
 */
export async function loadTimelineCommentsForParents(
  parentIds: readonly string[],
): Promise<TimelineComment[]> {
  if (!isTauri()) return [];
  const localAuthorIds = readLocalAuthorIdMap();
  const comments: TimelineComment[] = [];
  const seenParents = new Set<string>();
  const seenReplies = new Set<string>();
  for (const parentId of parentIds) {
    if (parentId.length === 0 || seenParents.has(parentId)) continue;
    seenParents.add(parentId);
    const rows = await loadAllTimelinePosts(parentId);
    for (const row of rows) {
      if (seenReplies.has(row.id)) continue;
      seenReplies.add(row.id);
      comments.push(dbRowToWebComment(row, localAuthorIds));
    }
  }
  return comments;
}

/**
 * Load the full timeline state with an explicit success flag. On ANY read
 * failure the result is `{ ok: false, state: null, error }` so the caller can
 * keep the state it already shows instead of replacing it with empty
 * collections. `lastGoodDesktopState` is preserved across failures.
 */
export async function loadTimelineStateResult(
  authorId?: string,
): Promise<TimelineLoadResult> {
  if (!isTauri()) {
    return { ok: true, state: readTimelineState() };
  }
  try {
    // Ensure the one-shot browser→SQLite import has landed before the first
    // read, so a freshly migrated database is visible immediately.
    await ensureDatabaseMigrated();
    const topRows = await loadAllTimelinePosts(null);
    // Read the local row → authorId map ONCE for the whole load (per-row
    // localStorage parsing would cost one JSON parse per row).
    const localAuthorIds = readLocalAuthorIdMap();
    const posts: TimelinePost[] = [];
    const comments: TimelineComment[] = [];
    for (const row of topRows) {
      posts.push(dbRowToWebPost(row, localAuthorIds));
      const replies = await loadAllTimelinePosts(row.id);
      for (const reply of replies) {
        comments.push(dbRowToWebComment(reply, localAuthorIds));
      }
    }
    const likedIds = await loadLikedIds(authorId);
    // Replies to remote posts now live in SQLite too (Wave 1E removed the
    // parent_id FK), but older desktop rows and wire enrichment still have a
    // localStorage copy. Merge both by id; the local copy wins so a reply
    // enriched with its signed wire id survives a reload.
    const mergedComments = new Map<string, TimelineComment>();
    for (const comment of comments) mergedComments.set(comment.id, comment);
    for (const comment of readTimelineState().comments) {
      mergedComments.set(comment.id, comment);
    }
    const state: TimelineState = {
      schemaVersion: TIMELINE_SCHEMA_VERSION,
      posts,
      likedIds,
      comments: [...mergedComments.values()],
    };
    timelineReadFailed = false;
    likedIdsCorrupt = false;
    lastGoodDesktopState = state;
    return { ok: true, state };
  } catch (error) {
    timelineReadFailed = true;
    return {
      ok: false,
      state: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Load the full timeline state (existing contract). On desktop this reads user
 * posts and replies from SQLite and the liked ids from the key/value store;
 * seeds are merged in later by the feed. On a DB error the previously loaded
 * state (or the localStorage read) is returned — never a fresh empty state
 * that would wipe the screen, and the failure latch blocks overwrites until a
 * load succeeds again. Callers that can handle the failure use
 * `loadTimelineStateResult()` instead.
 */
export async function loadTimelineState(authorId?: string): Promise<TimelineState> {
  const result = await loadTimelineStateResult(authorId);
  if (result.ok) return result.state;
  return lastGoodDesktopState ?? readTimelineState();
}

/**
 * Create a user post on desktop and return it with its DB-assigned id. The
 * caller adopts this id (not a locally generated one) so likes and the detail
 * view stay keyed to the persisted row.
 */
export async function createPostDb(
  message: string,
  author: { name: string; handle: string; avatar: string; authorId?: string },
  now: number = Date.now(),
  commentsEnabled: boolean = true,
): Promise<TimelinePost | null> {
  const text = clampTimelineMessage(message);
  if (text.length === 0 || !isTauri()) return null;
  try {
    const row = await dbCreateTimelinePost({
      authorHandle: author.handle,
      authorName: author.name,
      authorAvatar: author.avatar,
      content: text,
      createdAt: now,
      parentId: null,
      authorId: author.authorId ?? null,
      commentsEnabled,
    });
    // Keep the legacy localStorage tag as well: older builds still read it.
    if (author.authorId !== undefined) rememberLocalAuthorId(row.id, author.authorId);
    return dbRowToWebPost(row, readLocalAuthorIdMap());
  } catch {
    return null;
  }
}

/** Create a reply on desktop, returned with its DB-assigned id. */
export async function createReplyDb(
  postId: string,
  text: string,
  author: { name: string; handle: string; avatar: string; authorId?: string },
  now: number = Date.now(),
): Promise<TimelineComment | null> {
  const body = clampTimelineComment(text);
  if (body.length === 0 || !isTauri()) return null;
  try {
    const row = await dbCreateTimelinePost({
      authorHandle: author.handle,
      authorName: author.name,
      authorAvatar: author.avatar,
      content: body,
      createdAt: now,
      parentId: postId,
      authorId: author.authorId ?? null,
      commentsEnabled: true,
    });
    if (author.authorId !== undefined) rememberLocalAuthorId(row.id, author.authorId);
    return dbRowToWebComment(row, readLocalAuthorIdMap());
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Outbox bridge (`timeline_outbox` SSOT on Tauri, localStorage in browser) */
/* ------------------------------------------------------------------------ */

/** localStorage fallback key for the browser dev outbox (Tauri uses SQLite). */
export const TIMELINE_OUTBOX_FALLBACK_KEY = 'entei.timeline.outbox.v1';

/** Input accepted by `enqueueTimelineOutbox` (mirrors `outbox_enqueue`). */
export interface TimelineOutboxEnqueueInput {
  recordId: string;
  wireId?: string | null;
  kind: string;
  authorId: string;
  targetDay: string;
  payloadJson: string;
  createdAt?: number;
}

/** Options accepted by `listTimelineOutbox` (mirrors `outbox_list`). */
export interface TimelineOutboxListOptions {
  authorId?: string;
  includeFailedPermanent?: boolean;
  dueBefore?: number;
  limit?: number;
}

function readOutboxFallback(): DbOutboxRow[] {
  try {
    const raw = localStorage.getItem(TIMELINE_OUTBOX_FALLBACK_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DbOutboxRow =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).recordId === 'string' &&
        typeof (item as Record<string, unknown>).kind === 'string' &&
        typeof (item as Record<string, unknown>).state === 'string',
    );
  } catch {
    return [];
  }
}

function writeOutboxFallback(records: readonly DbOutboxRow[]): void {
  try {
    localStorage.setItem(TIMELINE_OUTBOX_FALLBACK_KEY, JSON.stringify(records));
  } catch {
    // Storage unavailable/full: the in-memory caller still sees the row.
  }
}

/**
 * Enqueue one outbound timeline record. On Tauri SQLite `timeline_outbox` is
 * the single source of truth; in the browser dev build a localStorage array
 * with the same conflict rules stands in.
 */
export async function enqueueTimelineOutbox(
  input: TimelineOutboxEnqueueInput,
): Promise<DbOutboxRow> {
  if (isTauri()) return dbOutboxEnqueue(input);
  const createdAt = input.createdAt ?? Date.now();
  const records = readOutboxFallback();
  const index = records.findIndex((row) => row.recordId === input.recordId);
  if (index >= 0) {
    const existing = records[index]!;
    if (existing.state !== 'pending') return existing;
    const updated: DbOutboxRow = {
      ...existing,
      wireId: input.wireId ?? existing.wireId,
      payloadJson: input.payloadJson,
      targetDay: input.targetDay,
    };
    records[index] = updated;
    writeOutboxFallback(records);
    return updated;
  }
  const created: DbOutboxRow = {
    recordId: input.recordId,
    wireId: input.wireId ?? null,
    kind: input.kind,
    authorId: input.authorId,
    targetDay: input.targetDay,
    payloadJson: input.payloadJson,
    state: 'pending',
    attempts: 0,
    lastError: null,
    nextRetryAt: 0,
    createdAt,
  };
  records.push(created);
  writeOutboxFallback(records);
  return created;
}

/** List outbox rows in queue order (oldest first). */
export async function listTimelineOutbox(
  opts: TimelineOutboxListOptions = {},
): Promise<DbOutboxRow[]> {
  if (isTauri()) return dbOutboxList(opts);
  const includeFailed = opts.includeFailedPermanent ?? false;
  const limit = Math.min(1000, Math.max(1, opts.limit ?? 100));
  return readOutboxFallback()
    .filter((row) => opts.authorId === undefined || row.authorId === opts.authorId)
    .filter((row) => includeFailed || row.state !== 'failed_permanent')
    .filter(
      (row) => opts.dueBefore === undefined || row.nextRetryAt <= opts.dueBefore,
    )
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0),
    )
    .slice(0, limit);
}

/** Update one outbox row's delivery state. */
export async function updateTimelineOutboxState(input: {
  recordId: string;
  state: DbOutboxState;
  attempts: number;
  lastError?: string | null;
  nextRetryAt: number;
}): Promise<DbOutboxRow> {
  if (isTauri()) return dbOutboxUpdateState(input);
  const records = readOutboxFallback();
  const index = records.findIndex((row) => row.recordId === input.recordId);
  if (index < 0) throw new Error('timeline outbox record not found');
  const updated: DbOutboxRow = {
    ...records[index]!,
    state: input.state,
    attempts: Math.max(0, input.attempts),
    lastError: input.lastError ?? null,
    nextRetryAt: input.nextRetryAt,
  };
  records[index] = updated;
  writeOutboxFallback(records);
  return updated;
}

/** Remove one outbox row; resolves `true` when a row was deleted. */
export async function removeTimelineOutbox(recordId: string): Promise<boolean> {
  if (isTauri()) return dbOutboxRemove(recordId);
  const records = readOutboxFallback();
  const next = records.filter((row) => row.recordId !== recordId);
  if (next.length === records.length) return false;
  writeOutboxFallback(next);
  return true;
}

/** Cancel every unsent outbox row targeting `targetId` (record id or wire id). */
export async function cancelTimelineOutboxByTarget(
  targetId: string,
  kinds?: string[],
): Promise<number> {
  if (isTauri()) return dbOutboxCancelByTarget(targetId, kinds);
  const wantedKinds = kinds ?? ['post', 'reply'];
  if (wantedKinds.length === 0) return 0;
  const records = readOutboxFallback();
  const next = records.filter(
    (row) =>
      row.state === 'sent' ||
      row.state === 'stored' ||
      !wantedKinds.includes(row.kind) ||
      (row.recordId !== targetId && row.wireId !== targetId),
  );
  writeOutboxFallback(next);
  return records.length - next.length;
}


