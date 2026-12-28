/**
 * Home timeline — `FeedComposer` + `TimelineFeed` as one island.
 * ---------------------------------------------------------------------------
 * Phase 1 of `docs/FREENET_SOCIAL_TIMELINE.md`: the Home feed shows seeded
 * community posts plus the posts this device publishes. Everything is local —
 * no network, no account (Freenet sync lands in a later phase).
 *
 * Layout follows the approved mockup: composer on top (avatar + a shadcn-style
 * block-end InputGroup holding the textarea, character count and Publish),
 * then a divider-separated post list with Comment / Like / Share on each item.
 * The thread reply composer uses the same joined InputGroup.
 *
 * Feed behaviour:
 * - **Newest first** — `mergeTimelinePosts` sorts every post by `createdAt`.
 * - **Pull to refresh** (touch) — dragging the feed down while the page is at
 *   the top reveals an indicator; releasing past `PULL_REFRESH_THRESHOLD`
 *   re-syncs the store (storage + clock) and shows the refresh state briefly.
 * - **Infinite scroll** — only `INITIAL_VISIBLE_POSTS` render at first; an
 *   `IntersectionObserver` sentinel appends `LOAD_MORE_STEP` older posts each
 *   time it enters the viewport, and a terminal label closes the feed.
 * - **Desktop new-post polling** — the feed re-reads the store on an interval
 *   (plus cross-tab `storage` events) and parks whatever arrived behind a
 *   "show N new posts" pill under the composer instead of yanking the reader's
 *   scroll position. Clicking it prepends the posts and glides to the top.
 *
 * - **Post detail** — clicking a post (or its Comment button) swaps the feed
 *   for a Twitter/X-style thread: back header, the focused post, a reply
 *   composer, and the replies below it.
 *
 * Hydration note: the device profile and the "time ago" labels only exist in
 * the browser, so both are gated behind a post-mount effect. That keeps the
 * prerendered HTML free of storage reads and prevents hydration mismatches;
 * the avatar keeps its fixed box so nothing shifts when it fills in.
 * ---------------------------------------------------------------------------
 */

'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  ArrowLeft,
  EllipsisVertical,
  MessageSquare,
  RefreshCw,
  Send,
  Share2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { HexAvatar } from '@/components/ui/hex-avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  TimelineFeedSkeleton,
  TimelineThreadSkeleton,
} from '@/components/home/TimelineSkeleton';

import { getDictionary } from '@i18n/index';
import {
  LOCALE_CHANGE_EVENT,
  type LocaleChangeDetail,
} from '@i18n/locale-events';
import type { Locale } from '@i18n/types';
import {
  PROFILE_CHANGED_EVENT,
  bindLocalProfileAuthor,
  deriveAutoProfileUsername,
  hasUnpublishedLocalProfileChanges,
  isPlaceholderProfileName,
  loadLocalProfile,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { adoptSavedDiscordAvatarOnce } from '@/features/player/profile/discord-avatar-migration';
import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';
import { dispatchAppReady } from '@/features/boot/boot-cover';
import {
  readHistoryIndex,
  withHistoryIndex,
} from '@/features/window/titlebar-history';
import { HISTORY_CHANGED_EVENT } from '@/features/window/titlebar-binding';
import {
  TIMELINE_POST_MAX_BYTES,
  TIMELINE_SEED_COMMENTS,
  TIMELINE_SEED_LIKE_COUNTS,
  clampTimelineComment,
  clampTimelineDraft,
  clampTimelineMessage,
  createPostDb,
  createReplyDb,
  createTimelineComment,
  createTimelinePost,
  deleteLocalTimelineEntry,
  formatMetricCount,
  formatRelativeTime,
  loadCanonicalIdMap,
  loadDeletedTimelineIds,
  loadTimelineCommentsForParents,
  loadTimelineState,
  loadTimelineStateResult,
  mergePostsById,
  mergeTimelinePosts,
  readCanonicalIdMap,
  readDeletedTimelineIds,
  readTimelineState,
  rememberCanonicalId,
  rememberLocalAuthorId,
  rememberTimelineLike,
  rollbackLocalTimelineTombstone,
  timelineSeedsEnabled,
  upsertLocalTimelineComment,
  writeDeletedTimelineIds,
  writeLikedIdsDb,
  writeTimelineState,
  TIMELINE_STORAGE_KEY,
  type TimelineComment,
  type TimelinePost,
  type TimelineState,
} from '@/features/timeline/timeline-store';
import {
  FREENET_OWNER_AUTHOR_ID,
  FREENET_TIMELINE_DEFAULT_RECENT_DAYS,
  FreenetTimelineClient,
  createLocalStoragePendingStore,
  decodeRetiredTimelineStateBytes,
  enqueuePendingFreenetRecord,
  fetchRetiredTimelineContractIds,
  freenetRecordToTimelinePost,
  isCanonicalIdHex,
  mergeFeedPosts,
  mergeRemoteRecords,
  mergeThreadComments,
  publishTimelineDelete,
  publishTimelineLike,
  publishTimelinePost,
  publishTimelineReply,
  recentUtcDays,
  recordOwnRecordId,
  repliesByParent,
  summarizeRecordLikes,
  utcDayLabel,
  utf8Length,
  verifyFreenetTimelineRecord,
  type FreenetReplyToCopy,
  type FreenetTimelineRecord,
} from '@/features/timeline/freenet-timeline';
import {
  FREENET_LEGACY_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateLocalPostsToContract,
  migrateRetiredContractsToCurrent,
  retiredChunkLabelCandidates,
} from '@/features/timeline/freenet-migration';
import { applyFreenetPublishOutcome } from '@/features/timeline/freenet-transport-status';
import {
  fetchFreenetIdentityStatus,
  signFreenetTimelineRecord,
} from '@/features/timeline/freenet-identity';
import {
  ONBOARDING_PATH,
  resolveOnboardingRedirect,
} from '@/features/onboarding/first-run';
import {
  filterDormantAuthors,
  normalizeProfileDisplay,
  postDisplay,
  type ProfileDisplay,
} from '@/features/timeline/freenet-profile';
import { resolvePostAvatar } from '@/features/timeline/freenet-avatar';
import {
  hydrateLocalProfileFromFreenet,
  loadFeedProfileAvatars,
  loadFeedProfileLastActive,
  loadFeedProfiles,
} from '@/features/timeline/freenet-profile-runtime';
import {
  noteOwnLikedPostIds,
  publishOwnPersonBundle,
  recordOwnSignedPost,
  syncOwnPersonBundle,
} from '@/features/timeline/person-bundle-runtime';
import type { BundleLikesView } from '@/features/timeline/person-bundle';
import { publishStoredIdentityBackup } from '@/features/timeline/freenet-identity-backup-runtime';
import {
  recordTimelineReactionDb,
  recordTimelineViewDb,
} from '@/features/timeline/freenet-activity';

interface LocalAuthor {
  name: string;
  handle: string;
  avatar: string;
  /**
   * The Freenet identity id of this device, when it has one. Tagging the local
   * post with it is what lets `mergeFeedPosts` recognise the network echo of
   * this very post (see `freenet-timeline.ts`); without it the echo would show
   * up twice.
   */
  authorId?: string;
}

/**
 * The author values persisted on a local row: never store an empty or legacy
 * `Kitsune-XXXX` display name (the display falls back to the signed handle).
 */
function storableAuthor(author: LocalAuthor): LocalAuthor {
  if (!isPlaceholderProfileName(author.name)) return author;
  return { ...author, name: author.handle };
}

/** Posts rendered before the user scrolls (the feed grows from here). */
export const INITIAL_VISIBLE_POSTS = 5;
// Upper bound on how long the feed skeleton waits for the first remote read
// before falling back to whatever is on screen (a silent node stalls it).
const FIRST_REMOTE_READ_TIMEOUT_MS = 8000;

/** Posts appended each time the scroll sentinel is reached. */
export const LOAD_MORE_STEP = 5;

/** Finger travel (px) that turns a pull gesture into a refresh. */
export const PULL_REFRESH_THRESHOLD = 60;

/** Ceiling for the pull indicator height so the drag stays bounded. */
export const PULL_REFRESH_MAX = 96;

/** How long the "refreshing" state stays visible after release. */
const REFRESH_SETTLE_MS = 600;

/**
 * Desktop poll cadence for "new posts" detection. Reads the local store today;
 * this is the hook a later Freenet sync phase plugs its fetch into.
 */
export const NEW_POSTS_POLL_INTERVAL_MS = 30_000;

/** Retry delay for the durable pending-like queue after a failed flush. */
export const PENDING_LIKE_FLUSH_RETRY_MS = 30_000;

/**
 * Session cap on automatic retired-migration attempts (initial pass + two
 * retries). Bounds network GETs if the node never reaches the ring.
 */
const MAX_RETIRED_MIGRATION_ATTEMPTS = 3;

/** Matches the `(min-width: 768px)` desktop breakpoint in `styles/timeline.css`. */
const DESKTOP_MEDIA_QUERY = '(min-width: 768px)';

/**
 * Accessible name for an action button that also shows a count: the count is
 * part of the name so a screen reader hears "Comment 2" instead of a bare
 * label with a silently skipped number.
 */
function actionLabel(label: string, countLabel: string): string {
  return countLabel.length === 0 ? label : `${label} ${countLabel}`;
}

/** Fill the `{count}` placeholder in the "show new posts" label. */
export function formatNewPostsLabel(template: string, count: number): string {
  return template.replace('{count}', String(count));
}

/**
 * Top-right overflow menu for one post or reply row (owner only).
 *
 * Generic shadcn DropdownMenu shell: today it carries the single destructive
 * "Hapus" item, and more items can be added here later without touching the
 * rows. The trigger stops click propagation so opening the menu on a feed card
 * never opens that post's detail view.
 */
function PostOptionsMenu({
  ariaLabel,
  deleteLabel,
  onDelete,
}: {
  ariaLabel: string;
  deleteLabel: string;
  onDelete: () => void;
}) {
  return (
    <div className="entei-timeline-menu">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="entei-timeline-menu-trigger"
            aria-label={ariaLabel}
            onClick={(event) => event.stopPropagation()}
          >
            <EllipsisVertical size={18} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 size={14} aria-hidden="true" />
            <span>{deleteLabel}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Apply the 30-day dormancy rule to thread replies (docs
 * `FREENET_ACTIVITY_AND_DECAY.md` §2). Only REMOTE replies are passed here:
 * local comments never enter the filter, replies without an authorId (local
 * rows) and this device's own signed replies are always kept, and an author
 * whose presence could not be fetched stays Active (`filterDormantAuthors`).
 */
export function filterThreadCommentsForDecay(
  remoteReplies: readonly TimelineComment[],
  lastActiveByAuthor: ReadonlyMap<string, number>,
  nowMs: number,
  selfAuthorId: string | null = null,
): TimelineComment[] {
  const kept: TimelineComment[] = [];
  const candidates: TimelineComment[] = [];
  for (const comment of remoteReplies) {
    const authorId = comment.authorId;
    if (
      typeof authorId !== 'string' ||
      authorId.length === 0 ||
      authorId === selfAuthorId
    ) {
      kept.push(comment);
    } else {
      candidates.push(comment);
    }
  }
  return [...kept, ...filterDormantAuthors(candidates, lastActiveByAuthor, nowMs)];
}

/** Union two like-id lists (post ids are unique, so order is not meaningful). */
function mergeLikedIds(
  primary: readonly string[],
  secondary: readonly string[],
): string[] {
  return [...new Set([...secondary, ...primary])];
}

/**
 * Union reply lists by id and append `incoming`, so the reply just written and
 * anything another tab stored meanwhile both survive the write.
 *
 * `incoming` is optional: a write that does not create a reply (publishing a
 * post, toggling a like) still has to merge, otherwise the raw React state
 * would overwrite replies another tab stored in the meantime.
 */
function mergeCommentsById(
  primary: readonly TimelineComment[],
  secondary: readonly TimelineComment[],
  incoming?: TimelineComment,
): TimelineComment[] {
  const byId = new Map<string, TimelineComment>();
  for (const comment of secondary) byId.set(comment.id, comment);
  for (const comment of primary) byId.set(comment.id, comment);
  if (incoming !== undefined && !byId.has(incoming.id)) {
    byId.set(incoming.id, incoming);
  }
  return [...byId.values()];
}

/**
 * The post id the given `history.state` points at, or null for the feed.
 *
 * The thread is part of the HISTORY, not just React state: an entry that
 * carries `enteiTimelinePost` means "this entry is that post's thread". Both
 * `popstate` and the first mount read it, so Back / Forward and a remount on a
 * thread entry all land on the same view (a marker whose post no longer exists
 * falls back to the feed).
 */
export function timelinePostFromState(state: unknown): string | null {
  if (typeof state !== 'object' || state === null) return null;
  const marker = (state as { enteiTimelinePost?: unknown }).enteiTimelinePost;
  return typeof marker === 'string' ? marker : null;
}

/** `history.state` access that survives embeddings without a usable history. */
function readTimelinePostMarker(): string | null {
  try {
    return timelinePostFromState(window.history.state);
  } catch {
    return null;
  }
}

/**
 * How `openPost` writes its entry: `replace` when the current entry already is
 * a thread entry (a second open must not stack a second one, or Back needs two
 * presses to leave the thread), `push` otherwise.
 */
export function threadHistoryAction(state: unknown): 'push' | 'replace' {
  return timelinePostFromState(state) === null ? 'push' : 'replace';
}

/**
 * The draft text for the next render.
 *
 * Clamping is skipped while an IME conversion is open: the composer budget is
 * BYTES, so a Japanese preedit is already over it halfway through typing, and
 * cutting the value mid-composition destroys the conversion. The clamp runs
 * again on `onCompositionEnd` and once more on send
 * (`clampTimelineMessage`), so nothing over budget can ever be published.
 */
function draftFromChange(event: ChangeEvent<HTMLTextAreaElement>): string {
  const value = event.target.value;
  const composing =
    (event.nativeEvent as Partial<InputEvent> | undefined)?.isComposing ===
    true;
  return composing ? value : clampTimelineDraft(value);
}

/**
 * True when the current history entry is the one `openPost` pushed for a
 * thread. Closing the thread must consume that entry (`history.back()`) rather
 * than stacking another one, or the browser's Back button would need two
 * presses to leave the page.
 */
function hasTimelineHistoryEntry(): boolean {
  return readTimelinePostMarker() !== null;
}

/**
 * The `history.state` value for a thread entry: the timeline marker plus the
 * title bar's own cursor.
 *
 * The title bar's ← / → buttons read `enteiHistoryIndex` (`titlebar-history.ts`)
 * and nothing else, so an entry pushed WITHOUT that key reads as "nowhere to go"
 * and the desktop ← stays inert — and on desktop the title bar is the only way
 * out of a thread (the in-thread back header is `display: none` there). The
 * index therefore advances here exactly like a ClientRouter navigation; every
 * key the router owns (`index`/`scrollX`/`scrollY`) is preserved by
 * `withHistoryIndex()`, and the current position is the source of truth, with a
 * missing/unwritten state falling back to 1 ("one entry back to the feed").
 *
 * Note (known constraint, deliberately unchanged): the cursor written into the
 * thread entry is the SAME `enteiHistoryIndex` the Astro ClientRouter's
 * navigations advance, so a thread entry counts as one navigation in the shared
 * in-app history. That is what makes ← leave the thread in one press and keeps
 * → disabled inside it, but it also means the cursor is a session-wide position
 * rather than a per-page one. A separate per-thread cursor would need a
 * different title-bar contract; the current behaviour is what
 * `titlebar-history.test.ts` and `timeline-feed.test.tsx` pin, so it is
 * documented here instead of reworked.
 */
function timelineHistoryState(
  state: unknown,
  postId: string,
): Record<string, unknown> {
  const base =
    typeof state === 'object' && state !== null
      ? (state as Record<string, unknown>)
      : {};
  return withHistoryIndex(
    { ...base, enteiTimelinePost: postId },
    (readHistoryIndex(state) ?? 0) + 1,
  );
}

/**
 * First-run gate state: 'checking' while the identity probe is in flight,
 * 'redirecting' once `/onboarding/` has been requested, 'show' for the feed.
 */
type OnboardingGate = 'checking' | 'show' | 'redirecting';

/**
 * Every render — SSR and the first client render — starts on 'checking', so
 * the prerendered `dist/index.html` and the hydrated tree are byte-identical
 * (empty). The feed is prerendered statically, and baking the dev seed feed
 * into that HTML made the shipped desktop app show seeds before the identity
 * probe settled. In the browser the probe resolves to `false` without any IPC
 * in a microtask, so the feed appears right after hydration.
 */
const INITIAL_ONBOARDING_GATE: OnboardingGate = 'checking';

/** Default redirect: replace (not push) so Back from onboarding cannot bounce. */
function defaultOnboardingRedirect(path: string): void {
  window.location.replace(path);
}

export interface TimelineFeedProps {
  /** Redirect hook (defaults to `location.replace`); tests inject a spy. */
  onRedirectToOnboarding?: (path: string) => void;
}

export default function TimelineFeed({
  onRedirectToOnboarding = defaultOnboardingRedirect,
}: TimelineFeedProps = {}) {
  // First-run gate: desktop Tauri with no identity cannot stay on Home (there
  // is no skip and no first-run flag — the on-disk identity is the state).
  const [onboardingGate, setOnboardingGate] =
    useState<OnboardingGate>(INITIAL_ONBOARDING_GATE);
  // The Home page is prerendered, so the initial locale must match the server
  // HTML. Reading `document.documentElement.lang` here would hydrate a
  // different locale than the prerendered markup; the mount effect below
  // adopts the stored locale instead.
  const [locale, setLocale] = useState<Locale>('id');
  // Owner-only moderation is keyed on the embedded contract owner identity
  // (`authorId === FREENET_OWNER_AUTHOR_ID`), matching the contract's delete
  // authorization rule.
  const [author, setAuthor] = useState<LocalAuthor | null>(null);
  const [localPosts, setLocalPosts] = useState<TimelinePost[]>([]);
  // Ids this device deleted (posts and replies, local row id and/or canonical
  // wire id). Tombstones hide the row immediately and survive a reload before
  // the network delete marker round-trips.
  const [deletedIds, setDeletedIds] = useState<string[]>(() =>
    readDeletedTimelineIds(),
  );
  const deletedIdsRef = useRef<string[]>(deletedIds);
  const [likedIds, setLikedIds] = useState<string[]>([]);
  const [comments, setComments] = useState<TimelineComment[]>([]);
  // The own person box's likes (reflection-only view).
  const [bundleLikes, setBundleLikes] = useState<BundleLikesView | null>(null);
  const bundleLikesRef = useRef<BundleLikesView | null>(null);
  const likedIdsRef = useRef<string[]>([]);
  // Optimistic press state per feed post id until the like publish settles.
  const [likeOverride, setLikeOverride] = useState<Record<string, boolean>>({});
  // Posts whose like publish is in flight (re-click is ignored while busy).
  const likeBusyRef = useRef<Set<string>>(new Set());
  const [likeBusy, setLikeBusy] = useState<Record<string, boolean>>({});
  // Serializes like publishes.
  const likeQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Local post id → canonical Freenet record id.
  const [canonicalIds, setCanonicalIds] = useState<Record<string, string>>(
    () => readCanonicalIdMap(),
  );
  const canonicalIdsRef = useRef<Record<string, string>>(canonicalIds);
  // Last active map resolved from profile `updated_at` for remote reply authors.
  // Unknown authors are absent = Active, so the decay filter keeps them.
  const presenceRequestedRef = useRef<Set<string>>(new Set());
  const [presenceLastActive, setPresenceLastActive] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  // Reaction observations already recorded this session.
  const recordedReactionRef = useRef<Set<string>>(new Set());
  const [freenetOnline, setFreenetOnline] = useState(false);
  // Current identity id, readable after awaits.
  const authorIdRef = useRef<string | undefined>(author?.authorId);
  // Post detail view: `null` is the feed, an id is that post's thread.
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [draft, setDraft] = useState('');
  // Per-post comment opt-in while composing. Default OFF and never persisted:
  // the toggle resets to OFF after the post is sent.
  const [commentsOptIn, setCommentsOptIn] = useState(false);
  const [now, setNow] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_POSTS);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  // Records that arrived over Freenet (posts / replies / likes). Memory only:
  // the network is the store, re-fetched on every mount.
  const [remoteRecords, setRemoteRecords] = useState<FreenetTimelineRecord[]>(
    [],
  );
  // Fetched Freenet profiles, keyed by identity id (docs §10.5). Empty until a
  // profile is resolved, and every post then renders its signed `handle` — the
  // documented fallback, not an error state.
  const [profiles, setProfiles] = useState<Map<string, ProfileDisplay>>(
    () => new Map(),
  );
  // Authors already asked for in this session, so a feed that keeps notifying
  // never re-GETs the same profile.
  const profileRequestedRef = useRef<Set<string>>(new Set());
  // Bumped on every local profile save so the own account profile display is
  // re-resolved (the account profile was just published by the editor).
  const [profileRevision, setProfileRevision] = useState(0);
  // Fetched avatars (docs §10.7 ③), keyed by identity id and holding a `blob:`
  // URL that the avatar cache owns (one per author, revoked when replaced). An
  // author whose avatar is not cached, oversized or undecodable is simply
  // absent, and the row keeps the default picture — the same fallback an
  // unfetched profile gets, with no toast.
  const [avatars, setAvatars] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  // First-load gate (skeleton): the local store read AND the first Freenet
  // remote read are both still in flight. The feed swaps the skeleton for the
  // real list (or the empty end label) the moment both settle.
  const [localLoaded, setLocalLoaded] = useState(false);
  const [localLoadFailed, setLocalLoadFailed] = useState(false);
  const [remoteFirstReadSettled, setRemoteFirstReadSettled] = useState(false);
  const [remoteLoadFailed, setRemoteLoadFailed] = useState(false);
  // First load in progress: the local store read has not settled yet, or it
  // came back empty and the first Freenet read is still in flight. When the
  // cache already holds posts we show them at once — no skeleton, no waiting
  // on the network.
  const firstLoadPending =
    !localLoaded ||
    (localPosts.length === 0 &&
      remoteRecords.length === 0 &&
      !remoteFirstReadSettled);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Freenet session for this mount. `null` until the first connect resolves,
  // and left null when no local node answers (the feed stays local).
  const freenetRef = useRef<FreenetTimelineClient | null>(null);
  // Last known remote parent ids, so `syncFromStorage` can re-merge local
  // replies hanging off remote parents from SQLite after replacing comments.
  const remoteParentIdsRef = useRef<Set<string>>(new Set());
  // Guards a retried migration: never two migrations at once, but a failed or
  // deferred attempt (locked identity / offline) may retry on unlock/online.
  const migrationInFlightRef = useRef(false);
  const startMigrationRef = useRef<(() => void) | null>(null);
  // Set when a retired-contract migration pass aborted before doing its work
  // (node not ready / peers 0 / unlocked identity later / transient read or
  // publish failure). The next successful remote sync retries it.
  const retiredMigrationNeedsRetryRef = useRef(false);
  // Session attempt counter (initial pass = 1) and a session cache of retired
  // ids already confirmed NotFound while the ring was reachable (never re-GET
  // them this session: no GET amplification on retries).
  const retiredMigrationAttemptsRef = useRef(0);
  const retiredMigrationExhaustedRef = useRef(false);
  const sessionEmptyRetiredIdsRef = useRef<Set<string>>(new Set());
  const loadedPastDaysRef = useRef<Set<string>>(new Set());
  // Serializes local fallback like writes so rapid presses cannot race.
  const fallbackLikeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const rootRef = useRef<HTMLElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // Posts the reader has not accepted yet. The snapshot is the parked payload;
  // `showNewPosts` re-reads the store and merges by id on top of it, so a write
  // made while the pill was waiting is never dropped.
  const pendingSnapshotRef = useRef<TimelinePost[] | null>(null);
  const pendingLikesRef = useRef<string[]>([]);
  const localPostsRef = useRef<TimelinePost[]>([]);
  const commentsRef = useRef<TimelineComment[]>([]);
  // Touch tracking lives in refs: the native listeners must see the current
  // values without being re-bound on every pointer move.
  const pullStartYRef = useRef<number | null>(null);
  const pullDistanceRef = useRef(0);
  const refreshingRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Boot cover release signal: sent once after identity + first feed paint. */
  const appReadySentRef = useRef(false);

  /** Re-sync the feed from SQLite/localStorage; keep the shown list on failure. */
  const syncFromStorage = useCallback(async (): Promise<TimelineState | null> => {
    const result = await loadTimelineStateResult(authorIdRef.current);
    if (!result.ok) {
      setLocalLoadFailed(true);
      trace('home', 'timeline_load_failed', { reason: result.error });
      return null;
    }
    setLocalLoadFailed(false);
    setLocalPosts(result.state.posts);
    setLikedIds(result.state.likedIds);
    let comments = result.state.comments;
    // `loadTimelineStateResult` only walks replies under local top-level rows;
    // replies hanging off REMOTE parents live in SQLite too and must survive
    // this wholesale replacement.
    if (isTauri() && remoteParentIdsRef.current.size > 0) {
      try {
        const remoteReplies = await loadTimelineCommentsForParents([
          ...remoteParentIdsRef.current,
        ]);
        if (remoteReplies.length > 0) {
          comments = mergeCommentsById(comments, remoteReplies);
        }
      } catch {
        // Keep the loaded local comments on a failed reply read.
      }
    }
    setComments(comments);
    setNow(Date.now());
    setVisibleCount(INITIAL_VISIBLE_POSTS);
    return result.state;
  }, []);

  // First-run gate (Tauri: desktop and Android): resolve the gate once per
  // mount before the feed can paint. `resolveOnboardingRedirect` returns `false`
  // without any IPC in a plain browser, so the dev feed appears immediately
  // there; on Tauri it costs one status round trip and a missing identity
  // redirects.
  const onboardingProbeRef = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    if (onboardingGate !== 'checking') return;
    // Reuse the in-flight probe if an effect re-invokes (StrictMode), so one
    // mount still runs exactly one status IPC and dispatches the redirect once.
    onboardingProbeRef.current ??= resolveOnboardingRedirect();
    let active = true;
    void onboardingProbeRef.current.then((redirect) => {
      if (!active) return;
      if (redirect) {
        setOnboardingGate('redirecting');
        trace('home', 'onboarding_redirect', {});
        onRedirectToOnboarding(ONBOARDING_PATH);
        return;
      }
      setOnboardingGate('show');
    });
    return () => {
      active = false;
    };
  }, [onboardingGate, onRedirectToOnboarding]);

  // Browser-only state: profile, persisted posts, likes, and the clock used by
  // the relative-time labels.
  useEffect(() => {
    const lang = document.documentElement.lang;
    if (lang === 'ja' || lang === 'en') setLocale(lang);

    // The composer author is read synchronously from the profile cache so it is
    // ready the instant the feed mounts — awaiting a desktop DB read here would
    // leave the composer authorless through the first paint. On desktop the
    // cache mirrors the SQLite profile (write-through + the profile dashboard's
    // DB hydration), so the synchronous read is consistent with the DB.
    const profile = readLocalProfile();
    setAuthor({
      name: profile.name,
      handle:
        profile.username.length > 0
          ? `@${profile.username}`
          : `@${deriveAutoProfileUsername()}`,
      avatar: profile.avatar,
    });

    let cancelled = false;
    // One-time startup migration: a profile still on a bundled default adopts
    // the Discord avatar a previous sign-in already saved on disk. The helper
    // gates desktop Tauri only, never overwrites a data-URL avatar, and runs at
    // most once per session — a failure keeps the bundled default silently.
    void adoptSavedDiscordAvatarOnce().then((avatar) => {
      if (cancelled || avatar === null) return;
      setAuthor((current) => (current === null ? current : { ...current, avatar }));
    });
    // Publish this device's Discord-keyed identity backup from Home.
    // Onboarding fires the publish and navigates away at once (a full page
    // load), so that detached request dies with the document — the backup was
    // never written and another device then fell back to "create an account".
    // Home stays alive, so retry here (bounded backoff, stops on success).
    void (async () => {
      const delays = [0, 4000, 12000, 30000];
      for (const delay of delays) {
        if (cancelled) return;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (cancelled) return;
        const outcome = await publishStoredIdentityBackup();
        if (outcome.status === 'published' || outcome.status === 'unchanged') return;
        // Permanent states: retrying cannot change the outcome, so stop the
        // timer chain instead of waking up for nothing.
        if (outcome.status === 'local-only') return;
        if (
          outcome.status === 'failed' &&
          (outcome.reason === 'unbound-discord' ||
            outcome.reason === 'binding-changed')
        ) {
          return;
        }
      }
    })();
    void (async () => {
      // The identity id is resolved first so the SQLite reads below can be
      // scoped to this identity and the local profile cache is bound before a
      // cleared-localStorage device reads SQLite.
      const status = await fetchFreenetIdentityStatus();
      if (cancelled) return;
      const authorId = status?.authorId ?? undefined;
      if (authorId !== undefined) {
        bindLocalProfileAuthor(authorId);
        authorIdRef.current = authorId;
        let hydrated = profile;
        try {
          hydrated = await loadLocalProfile();
        } catch {
          hydrated = profile;
        }
        if (cancelled) return;
        setAuthor((current) =>
          current === null
            ? current
            : {
                ...current,
                authorId,
                name: hydrated.name,
                handle:
                  hydrated.username.length > 0
                    ? `@${hydrated.username}`
                    : `@${deriveAutoProfileUsername()}`,
                avatar: hydrated.avatar,
              },
        );
        // Identity is now unlocked/known: locked passes never consumed retry
        // budget, and this is a fresh chance to run the retired migration.
        retiredMigrationAttemptsRef.current = 0;
        retiredMigrationExhaustedRef.current = false;
      }
      try {
        const canonicalMap = await loadCanonicalIdMap();
        if (cancelled) return;
        canonicalIdsRef.current = canonicalMap;
        setCanonicalIds(canonicalMap);
      } catch {
        trace('home', 'timeline_canonical_map_load_failed', {});
      }
      try {
        const deleted = await loadDeletedTimelineIds();
        if (cancelled) return;
        deletedIdsRef.current = deleted;
        setDeletedIds(deleted);
      } catch {
        trace('home', 'timeline_deleted_ids_load_failed', {});
      }
      const state = await syncFromStorage();
      if (cancelled) return;
      setLocalLoaded(true);
      // Restore the view the CURRENT history entry describes. On a plain Home
      // load the entry is the feed (no marker); a remount on a thread entry (a
      // ClientRouter return, a reload) must show that thread instead of
      // silently dropping to the feed while the entry still says "thread".
      // The marker only counts when the post still exists in the store — one
      // another tab removed falls back to the feed.
      const marker = readTimelinePostMarker();
      if (
        marker !== null &&
        state !== null &&
        mergeTimelinePosts(state.posts).some((post) => post.id === marker)
      ) {
        setSelectedPostId(marker);
      }
      trace('home', 'feed_ready', {
        posts: state?.posts.length ?? 0,
        likes: state?.likedIds.length ?? 0,
        comments: state?.comments.length ?? 0,
        hasProfileName: profile.name.trim().length > 0,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [syncFromStorage]);

  // Boot cover: release only after the identity gate settled on 'show' AND the
  // initial feed state has been read (`now` is set by syncFromStorage together
  // with the first posts). A redirect keeps the cover up through navigation.
  useEffect(() => {
    if (onboardingGate !== 'show' || now === null || appReadySentRef.current) return;
    appReadySentRef.current = true;
    dispatchAppReady();
  }, [onboardingGate, now]);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<LocaleChangeDetail>).detail;
      if (detail?.locale) setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  /**
   * Follow local profile edits (name / `@username` / avatar) without a remount.
   *
   * `writeLocalProfile` announces every save, so the composer author and every
   * row authored by this device (handle AND avatar) update immediately. The
   * signed `handle` inside past posts is never rewritten — only the display is
   * resolved from the current profile (docs §10.5).
   */
  useEffect(() => {
    const onProfileChanged = () => {
      const profile = readLocalProfile();
      setAuthor((current) =>
        current === null
          ? current
          : {
              ...current,
              name: profile.name,
              handle:
                profile.username.length > 0
                  ? `@${profile.username}`
                  : `@${deriveAutoProfileUsername()}`,
              avatar: profile.avatar,
            },
      );
      setProfileRevision((value) => value + 1);
    };
    window.addEventListener(PROFILE_CHANGED_EVENT, onProfileChanged);
    return () =>
      window.removeEventListener(PROFILE_CHANGED_EVENT, onProfileChanged);
  }, []);

  // Mirror the rendered posts so the polling callback can diff without being
  // re-created on every publish.
  useEffect(() => {
    authorIdRef.current = author?.authorId;
  }, [author?.authorId]);

  useEffect(() => {
    localPostsRef.current = localPosts;
    commentsRef.current = comments;
  }, [localPosts]);
  useEffect(() => {
    deletedIdsRef.current = deletedIds;
  }, [deletedIds]);
  useEffect(() => {
    likedIdsRef.current = likedIds;
  }, [likedIds]);
  useEffect(() => {
    canonicalIdsRef.current = canonicalIds;
  }, [canonicalIds]);
  useEffect(() => {
    bundleLikesRef.current = bundleLikes;
  }, [bundleLikes]);

  /** Canonical id for a feed post id: itself when already canonical, else the map. */
  const canonicalIdFor = useCallback((postId: string): string | null => {
    if (isCanonicalIdHex(postId)) return postId;
    return canonicalIdsRef.current[postId] ?? null;
  }, []);

  /** Canonicalize local legacy liked ids using the local→canonical map. */
  const canonicalizeLikedIds = useCallback(
    (ids: readonly string[]): string[] => {
      const resolved = new Set<string>();
      for (const id of ids) {
        if (isCanonicalIdHex(id)) resolved.add(id);
        else {
          const mapped = canonicalIdsRef.current[id];
          if (mapped !== undefined && isCanonicalIdHex(mapped)) resolved.add(mapped);
        }
      }
      return [...resolved].sort();
    },
    [],
  );

  /**
   * This identity's current liked canonical post ids, for the person box
   * publish: `like` records authored by this identity plus canonicalized local
   * fallback ids.
   */
  const ownLikedPostIds = useCallback((): string[] => {
    const selfAuthorId = author?.authorId ?? null;
    const fromRecords =
      selfAuthorId === null
        ? []
        : remoteRecords
            .filter((record) => record.kind === 'like' && record.author === selfAuthorId)
            .map((record) => record.parent ?? '')
            .filter((id) => isCanonicalIdHex(id));
    const bundle = bundleLikesRef.current;
    const legacy =
      bundle !== null
        ? bundle.liked_post_ids
        : canonicalizeLikedIds(likedIdsRef.current);
    return [...new Set([...fromRecords, ...legacy])];
  }, [author?.authorId, remoteRecords, canonicalizeLikedIds]);

  // Keep the person-bundle runtime supplied with this identity's current own
  // liked ids. Never note an EMPTY list before a real source is loaded.
  useEffect(() => {
    const selfAuthorId = author?.authorId;
    if (!selfAuthorId) return;
    const fromRecords = remoteRecords
      .filter((record) => record.kind === 'like' && record.author === selfAuthorId)
      .map((record) => record.parent ?? '')
      .filter((id) => isCanonicalIdHex(id));
    if (fromRecords.length > 0) {
      noteOwnLikedPostIds([...new Set(fromRecords)]);
      return;
    }
    if (bundleLikes !== null) {
      noteOwnLikedPostIds(bundleLikes.liked_post_ids);
      return;
    }
    if (likedIds.length > 0) {
      noteOwnLikedPostIds(canonicalizeLikedIds(likedIds));
    }
  }, [
    remoteRecords,
    likedIds,
    canonicalIds,
    bundleLikes,
    author?.authorId,
    canonicalizeLikedIds,
  ]);

  /** Remember a local-row id → canonical post id mapping (state + storage). */
  const rememberCanonical = useCallback(
    (localId: string, canonicalId: string, authorId?: string) => {
      if (localId === canonicalId || !isCanonicalIdHex(canonicalId)) {
        return;
      }
      if (canonicalIdsRef.current[localId] !== canonicalId) {
        const next = { ...canonicalIdsRef.current, [localId]: canonicalId };
        canonicalIdsRef.current = next;
        setCanonicalIds(next);
      }
      // Single write path: localStorage + SQLite `wire_id_map` with the author.
      // Called even when localStorage already matches so a Tauri install still
      // backfills a missing SQLite row.
      rememberCanonicalId(
        localId,
        canonicalId,
        authorId ?? authorIdRef.current ?? undefined,
      );
    },
    [],
  );

  /**
   * Resolve display fields for the authors of newly arrived posts.
   *
   * Best effort by design (docs §10.5): the cache answers immediately, a stale
   * or unknown author costs one serialized GET, and anything unresolvable simply
   * keeps the signed `handle` the post already carries. No toast, no error UI.
   *
   * Returns a promise so the caller can chain the avatar refresh behind it: a
   * profile **version rise** replaces the author's picture in the URL cache, and
   * the avatars must be re-read only AFTER that has been discovered.
   */
  const resolveProfiles = useCallback(
    async (authorIds: readonly string[]): Promise<Map<string, ProfileDisplay>> => {
      const pending = authorIds.filter(
        (id) => id.length > 0 && !profileRequestedRef.current.has(id),
      );
      if (pending.length === 0) return new Map();
      for (const id of pending) profileRequestedRef.current.add(id);
      const resolved = await loadFeedProfiles(pending);
      // Forget the authors that could NOT be resolved (offline node, unhosted
      // profile, a still-starting node): the next notification retries them
      // instead of leaving them on the handle for the whole session.
      for (const id of pending) {
        if (!resolved.has(id)) profileRequestedRef.current.delete(id);
      }
      if (resolved.size === 0) return resolved;
      setProfiles((current) => {
        const next = new Map(current);
        for (const [authorId, display] of resolved) next.set(authorId, display);
        return next;
      });
      return resolved;
    },
    [],
  );

  /**
   * Load the cached avatars for the authors of newly arrived posts
   * (docs §10.7 ③).
   *
   * The bytes come from the SQLite cache, so this never waits on the network and
   * never blocks the render: the rows paint with the default picture first and
   * swap in when a URL arrives. An author with no shared avatar, an oversized
   * one or an undecodable one gets `null`, which leaves the default picture in
   * place — no toast, exactly like an unfetched profile.
   *
   * The "already read" gate lives in the runtime (`avatarAttempted`), NOT here:
   * a profile version rise has to be able to clear it in the same place that
   * discovers the rise, otherwise a changed picture would never be picked up
   * during a session (review MED 2).
   */
  const resolveAvatars = useCallback((authorIds: readonly string[]) => {
    const ids = [...new Set(authorIds.filter((id) => id.length > 0))];
    if (ids.length === 0) return;
    void (async () => {
      const resolved = await loadFeedProfileAvatars(ids);
      if (resolved.urls.size === 0) return;
      setAvatars((current) => {
        let changed = false;
        const next = new Map(current);
        for (const [authorId, url] of resolved.urls) {
          if (url === null) {
            if (next.delete(authorId)) changed = true;
          } else if (next.get(authorId) !== url) {
            next.set(authorId, url);
            changed = true;
          }
        }
        // Returning `current` unchanged skips a pointless re-render of the whole
        // feed on every notification.
        return changed ? next : current;
      });
    })();
  }, []);

  // The account profile is the source of truth: on mount / when the identity
  // id arrives, hydrate the local profile cache from Freenet (existing devices
  // with a legacy random/stale name migrate here) and resolve the own account
  // profile for author display.
  useEffect(() => {
    const authorId = author?.authorId;
    if (!authorId) return;
    void hydrateLocalProfileFromFreenet(authorId).catch(() => undefined);
  }, [author?.authorId]);

  // Resolve (and re-resolve after a local profile save / when the node comes
  // online) the own account profile so every own post shows the profile
  // contract's display_name / @handle. The online dependency matters: a first
  // attempt against a still-starting node resolves nothing (`resolveProfiles`
  // drops the author from the requested set), and the local-only feed has no
  // incoming notification to trigger a retry.
  useEffect(() => {
    const authorId = author?.authorId;
    if (!authorId) return;
    profileRequestedRef.current.delete(authorId);
    void resolveProfiles([authorId]).then(() => resolveAvatars([authorId]));
  }, [author?.authorId, profileRevision, freenetOnline, resolveProfiles, resolveAvatars]);

  /**
   * The picture to show for one post (docs §10.7 ③). The rule itself is pure
   * and tested in `freenet-avatar.ts` → `resolvePostAvatar`.
   */
  const avatarFor = useCallback(
    (post: { authorId?: string | null; avatar: string }): string =>
      resolvePostAvatar(
        post,
        avatars,
        author?.authorId ?? null,
        // Our own rows follow the LOCAL picture, so changing it in the profile
        // editor updates every past post immediately (the stored `avatar` is
        // only the picture at the time of writing).
        author?.avatar,
      ),
    [avatars, author?.authorId, author?.avatar],
  );

  /** Fold incoming timeline records into the local remote state (deduped). */
  const adoptRemoteRecords = useCallback(
    (incoming: readonly FreenetTimelineRecord[]) => {
      // Any successful remote read (initial subscribe, pull refresh, periodic
      // refresh loop, reconnect) proves the node can serve contract GETs: a
      // retired migration that aborted while peers were still 0 is retried
      // here. Once every instance is handled the flag stays false (no re-run).
      if (retiredMigrationNeedsRetryRef.current) {
        startMigrationRef.current?.();
      }
      if (incoming.length === 0) return;
      // Records just arrived from a peer: drop the skeleton now rather than
      // waiting for the whole multi-day read to finish.
      setRemoteFirstReadSettled(true);
      setRemoteRecords((current) => mergeRemoteRecords(current, incoming));
      const authorIds: string[] = [];
      for (const record of incoming) {
        authorIds.push(record.author);
        if (record.reply_to_copy !== null && record.reply_to_copy !== undefined) {
          authorIds.push(record.reply_to_copy.author);
        }
      }
      void resolveProfiles(authorIds).then(() => resolveAvatars(authorIds));
    },
    [resolveProfiles, resolveAvatars],
  );

  // A different identity must never inherit the previous one's box likes.
  useEffect(() => {
    setBundleLikes(null);
  }, [author?.authorId]);

  // Person box (docs §10.16): on Home mount / identity arrival, GET the own
  // box and reflect its likes as a reflection-only view. (The timeline feed
  // itself now comes from the daily Board+chunk contracts.)
  useEffect(() => {
    const authorId = author?.authorId;
    if (!authorId) return;
    let cancelled = false;
    void syncOwnPersonBundle(authorId)
      .then((applied) => {
        if (cancelled) return;
        if (applied === null || applied.stale || applied.likes === null) return;
        setBundleLikes(applied.likes);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [author?.authorId]);

  // Freenet sync. Best effort by design: the client retries the connection
  // forever with exponential backoff (1 s → 2 m 30 s, plus a wake-up retry on
  // `online` / tab-visible), so a node that is still starting — the Android
  // cold start compiles the contract before it ever listens — is picked up the
  // moment it comes up instead of leaving the reader silently offline for the
  // whole session. Nothing here blocks the feed or raises an error: the local
  // timeline is the fallback at every step, and the only record is the trace.
  useEffect(() => {
    /**
     * Carry this device's local posts into the CURRENT timeline contract once
     * the session is live. The contract is a grow-set, so a version rotation
     * (v1 → v2) needs the user's own posts re-signed and republished; the
     * persisted marker per contract id makes this a no-op after the first
     * successful hand-off.
     */
    // One display source for every signature: the current profile. Signing a
    // legacy record with the handle it carried back then would give the same
    // post a second id and publish a twin of it.
    const readOwnDisplay = async (): Promise<{
      name: string;
      handle: string;
    } | null> => {
      const profile = readLocalProfile();
      const handle =
        profile.username.length > 0
          ? `@${profile.username}`
          : `@${deriveAutoProfileUsername()}`;
      const name = profile.name.trim() || handle;
      return { name, handle };
    };
    const startLocalPostMigration = () => {
      if (migrationInFlightRef.current) return;
      migrationInFlightRef.current = true;
      void (async () => {
        try {
          const live = freenetRef.current;
          await migrateLocalPostsToContract({
            readOwnDisplay,
            readLocalPosts: async () => (await loadTimelineState()).posts,
            readLocalReplies: async () => (await loadTimelineState()).comments,
            canonicalIds: { ...canonicalIdsRef.current },
            fetchStatus: fetchFreenetIdentityStatus,
            signRecord: signFreenetTimelineRecord,
            publishRecord: (record, day) =>
              live?.publishRecordNow(record, day) ?? Promise.resolve(false),
            markerStore: createLocalStorageMigrationStore(),
          }).then(async (result) => {
            trace('home', 'freenet_migrate_local_posts', { ...result });
            if (live === null) return undefined;
            if (retiredMigrationExhaustedRef.current) return undefined;
            // The retired id list comes from Rust (single source of truth): every
            // retired contract is migrated generically, so a rotation only needs
            // its new retired id appended there.
            const retiredContractIds = await fetchRetiredTimelineContractIds();
            if (retiredContractIds.length === 0) {
              trace('home', 'freenet_migrate_retired_list_unavailable', {});
            }
            // Dynamic derivation needs past-day labels: on an empty device the
            // current state has no dates yet, so scan a fixed lookback window
            // plus any day already known locally (local posts / loaded days).
            const knownDays = new Set<string>(loadedPastDaysRef.current);
            for (const post of localPostsRef.current) {
              knownDays.add(utcDayLabel(post.createdAt));
            }
            const retiredLabelCandidates = retiredChunkLabelCandidates(
              Date.now(),
              knownDays,
            );
            const nextAttempt = retiredMigrationAttemptsRef.current + 1;
            return migrateRetiredContractsToCurrent({
              retiredContractIds,
              retiredLabelCandidates,
              knownEmptyRetiredIds: sessionEmptyRetiredIdsRef.current,
              recordEmptyRetiredIds: (ids) => {
                for (const id of ids) sessionEmptyRetiredIdsRef.current.add(id);
              },
              readOwnDisplay,
              readContractState: (id) => live.getContractRawState(id),
              decodeRetiredStateBytes: (bytes) =>
                decodeRetiredTimelineStateBytes(bytes),
              isRecordValid: (record) => verifyFreenetTimelineRecord(record),
              readExistingRecords: async () => {
                // Reuse the live client's already-read records: the startup
                // read already fetched the current window, so no duplicate
                // 8-day GET is needed (falls back to the shared in-flight read).
                const known = live.getKnownRecords();
                if (known.length > 0) return known;
                const current = await live.loadFullStateDetailed();
                if (current.kind === 'ok' || current.kind === 'empty') {
                  return current.state.records;
                }
                return null;
              },
              // Resolve cross-author parents/records outside the default 7-day
              // window (e.g. 8–14 days ago) by reading that UTC day from the
              // current contract on demand.
              readExistingDayRecords: (day) => live.loadDay(day),
              publishRecord: (record, day) => live.publishRecordNow(record, day),
              fetchStatus: fetchFreenetIdentityStatus,
              signRecord: signFreenetTimelineRecord,
              markerStore: createLocalStorageMigrationStore(
                undefined,
                FREENET_LEGACY_MIGRATION_KEY,
              ),
            }).then((retired) => {
              // A locked identity did no GETs: never let it consume the retry
              // budget (an unlock later must still be able to migrate).
              const locked = retired.locked === true;
              const attempt = locked
                ? retiredMigrationAttemptsRef.current
                : nextAttempt;
              if (!locked) retiredMigrationAttemptsRef.current = attempt;
              trace('home', 'freenet_migrate_retired_done', {
                ...retired,
                attempt,
              });
              const needsRetry =
                retired.existingUnavailable === true ||
                retired.locked === true ||
                retired.failed > 0 ||
                retired.readErrors > 0 ||
                retired.dynamicIdsUnavailable === true ||
                // NotFound-only pass (ring may still be partially connected):
                // nothing was read but skipped instances exist.
                (retired.contractsRead === 0 && retired.skipped > 0);
              if (
                needsRetry &&
                !locked &&
                attempt >= MAX_RETIRED_MIGRATION_ATTEMPTS
              ) {
                retiredMigrationNeedsRetryRef.current = false;
                retiredMigrationExhaustedRef.current = true;
                trace('home', 'freenet_migrate_retired_retry_exhausted', {
                  attempt,
                });
                return;
              }
              retiredMigrationNeedsRetryRef.current = needsRetry;
              if (needsRetry) {
                trace('home', 'freenet_migrate_retired_retry_pending', {
                  attempt,
                });
                return;
              }
              // Completed pass: the retry chain ends and the budget resets for
              // any future (reconnect / explicit refresh) migration chain.
              retiredMigrationAttemptsRef.current = 0;
              retiredMigrationExhaustedRef.current = false;
              // Recovered records are emitted by `publishRecordNow` itself
              // (publishRecordToDay merges + emits), so no full-window re-read
              // (8 days, ~8 s) is needed here.
            });
          });
        } finally {
          migrationInFlightRef.current = false;
        }
      })();
    };
    startMigrationRef.current = startLocalPostMigration;
    const client = new FreenetTimelineClient({
      onStatus: (status) => {
        trace(
          'home',
          status === 'online' ? 'freenet_ready' : 'freenet_offline',
          {},
        );
        setFreenetOnline(status === 'online');
        if (status === 'online') {
          setRemoteLoadFailed(false);
        }
      },
      // Durable queue: a post made while the timeline client is offline (or
      // the node has not joined the ring yet) is signed already and survives
      // a restart, then goes out as soon as a session is live.
      pendingStore: createLocalStoragePendingStore(),
      onPublish: (outcome) => {
        applyFreenetPublishOutcome(outcome);
      },
    });
    freenetRef.current = client;
    // First remote read settles once the initial subscribe resolves (records
    // arrived, the node is offline, or the connect timed out). Failures also
    // count as settled: the feed must never stay on the skeleton forever.
    let disposed = false;
    setRemoteFirstReadSettled(false);
    setRemoteLoadFailed(false);
    // A silent node can stall the first read for a long time: bound the
    // skeleton so an empty store never sits on it forever. A timeout is a
    // failed read (offline/retry UI), never a true "0 posts".
    const settleTimer = window.setTimeout(() => {
      if (disposed) return;
      setRemoteLoadFailed(true);
      setRemoteFirstReadSettled(true);
    }, FIRST_REMOTE_READ_TIMEOUT_MS);
    void client
      .subscribe(adoptRemoteRecords)
      .catch(() => false)
      .then((connected) => {
        window.clearTimeout(settleTimer);
        if (disposed) return;
        setRemoteLoadFailed(!connected);
        setRemoteFirstReadSettled(true);
        // The live feed's first read is done: only now run the migration
        // (its retired sweep must never compete with the startup fetch).
        if (connected) startLocalPostMigration();
      });
    return () => {
      disposed = true;
      retiredMigrationNeedsRetryRef.current = false;
      retiredMigrationAttemptsRef.current = 0;
      retiredMigrationExhaustedRef.current = false;
      sessionEmptyRetiredIdsRef.current.clear();
      startMigrationRef.current = null;
      freenetRef.current = null;
      client.disconnect();
    };
  }, [adoptRemoteRecords]);

  const t = getDictionary(locale).timeline;
  // Records → feed rows: only `post`/`reply` records are posts (likes are
  // aggregated separately). Replies carry `parentId` and are excluded below.
  const remotePosts = useMemo(
    () =>
      remoteRecords
        .filter((record) => record.kind === 'post' || record.kind === 'reply')
        .map(freenetRecordToTimelinePost),
    [remoteRecords],
  );
  const remoteTopLevel = useMemo(
    () => remotePosts.filter((post) => post.parentId === undefined),
    [remotePosts],
  );
  // Device-local delete tombstones as a set for O(1) row/comment filtering.
  const deletedIdSet = useMemo(() => new Set(deletedIds), [deletedIds]);
  /** True when the row (its own id or its canonical wire id) was deleted here. */
  const isDeletedEntry = useCallback(
    (id: string, wireId?: string): boolean => {
      if (deletedIdSet.has(id)) return true;
      if (wireId !== undefined && deletedIdSet.has(wireId)) return true;
      const canonical = canonicalIds[id];
      return canonical !== undefined && deletedIdSet.has(canonical);
    },
    [deletedIdSet, canonicalIds],
  );
  const feed = useMemo(
    // `selfAuthorId` lets an echo of our own post be recognised even when the
    // local row has no identity tag (it was written before the identity was
    // pinned, or read back from storage on the next launch). Tagging the local
    // rows with it is also what makes a past post resolve to the CURRENT
    // profile: every row in the local store was written on this device, while
    // the bundled seeds come from `mergeTimelinePosts` (never from the store).
    () => {
      const selfAuthorId = author?.authorId ?? null;
      // Canonical wire ids are the highest-priority dedupe key: a remote echo
      // whose id matches a local row's wire id (or learned canonical mapping)
      // is dropped before merging, without ever rewriting an undefined
      // `authorId` to the current identity (identity-switch misattribution).
      const localIds = new Set<string>();
      const localCanonical = new Set<string>();
      for (const post of localPosts) {
        localIds.add(post.id);
        const canonical = post.wireId ?? canonicalIds[post.id];
        if (canonical !== undefined && canonical.length > 0) {
          localCanonical.add(canonical);
        }
      }
      const remoteDeduped = remoteTopLevel.filter(
        (post) => !localIds.has(post.id) && !localCanonical.has(post.id),
      );
      return mergeFeedPosts(localPosts, remoteDeduped, { selfAuthorId }).filter(
        (post) => !isDeletedEntry(post.id, post.wireId),
      );
    },
    [localPosts, remoteTopLevel, canonicalIds, author?.authorId, isDeletedEntry],
  );
  const canPublish = clampTimelineMessage(draft).length > 0;
  const visiblePosts = useMemo(
    () => feed.slice(0, visibleCount),
    [feed, visibleCount],
  );
  const hasMore = visibleCount < feed.length;

  // Post detail view data. `selectedPost` is null when the id no longer exists
  // (e.g. another tab removed it), which falls back to the feed.
  const selectedPost = useMemo(
    () =>
      selectedPostId === null
        ? null
        : (feed.find((post) => post.id === selectedPostId) ?? null),
    [feed, selectedPostId],
  );
  // Remote replies grouped by parent once per remote-state change, so per-post
  // thread lookups are O(1) instead of scanning every remote post per card.
  const remoteRepliesByParent = useMemo(
    () => repliesByParent(remoteRecords),
    [remoteRecords],
  );
  // Local comments and dev seeds grouped by post id once (same reason).
  const localCommentsByPost = useMemo(() => {
    const map = new Map<string, TimelineComment[]>();
    for (const comment of comments) {
      const list = map.get(comment.postId);
      if (list === undefined) map.set(comment.postId, [comment]);
      else list.push(comment);
    }
    return map;
  }, [comments]);
  const seedCommentsByPost = useMemo(() => {
    const map = new Map<string, TimelineComment[]>();
    if (!timelineSeedsEnabled()) return map;
    for (const comment of TIMELINE_SEED_COMMENTS) {
      const list = map.get(comment.postId);
      if (list === undefined) map.set(comment.postId, [comment]);
      else list.push(comment);
    }
    return map;
  }, []);
  // Thread replies for a post: local replies + Freenet reply posts (`parent`
  // set, matched by the post id or its canonical wire id) + dev seeds, oldest
  // first. Shared by the detail thread and the feed's comment counts so both
  // agree on every device.
  const threadCommentsFor = useCallback(
    (post: TimelinePost): TimelineComment[] => {
      const canonicalId = canonicalIdFor(post.id);
      const remoteReplies: TimelineComment[] = [
        ...(remoteRepliesByParent.get(post.id) ?? []),
      ];
      if (canonicalId !== null && canonicalId !== post.id) {
        remoteReplies.push(...(remoteRepliesByParent.get(canonicalId) ?? []));
      }
      const rehomed = remoteReplies.map((comment) => ({
        ...comment,
        postId: post.id,
      }));
      // 30-day dormancy (docs §2/§3.3) applies to OTHER authors' remote replies
      // only. Local comments, bundled seeds and this device's own replies never
      // pass through the filter, and authors whose presence could not be
      // fetched stay Active.
      const visibleRemote = filterThreadCommentsForDecay(
        rehomed,
        presenceLastActive,
        now ?? Date.now(),
        author?.authorId ?? null,
      );
      const merged = mergeThreadComments(
        localCommentsByPost.get(post.id) ?? [],
        visibleRemote,
        {
          postId: post.id,
          selfAuthorId: author?.authorId ?? null,
        },
      );
      const seeds = seedCommentsByPost.get(post.id) ?? [];
      return [...merged, ...seeds]
        .sort((a, b) => a.createdAt - b.createdAt)
        .filter((comment) => !isDeletedEntry(comment.id, comment.wireId));
    },
    [
      canonicalIdFor,
      remoteRepliesByParent,
      localCommentsByPost,
      seedCommentsByPost,
      author?.authorId,
      presenceLastActive,
      now,
      isDeletedEntry,
    ],
  );
  // Restore local replies hanging off REMOTE parents from SQLite (their parent
  // is not a local top-level row, so `loadTimelineStateResult` does not walk
  // them). Survives a cleared localStorage.
  useEffect(() => {
    if (!isTauri() || remoteRecords.length === 0) return;
    const parentIds = new Set<string>();
    for (const record of remoteRecords) {
      if (record.kind === 'post') parentIds.add(record.id);
      else if (record.kind === 'reply' && record.parent !== null) {
        parentIds.add(record.parent);
      }
    }
    remoteParentIdsRef.current = parentIds;
    if (parentIds.size === 0) return;
    let cancelled = false;
    void loadTimelineCommentsForParents([...parentIds])
      .then((fetched) => {
        if (cancelled || fetched.length === 0) return;
        setComments((current) => mergeCommentsById(current, fetched));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [remoteRecords]);

  // Fetch last-activity times for remote authors from their profile
  // `updated_at` combined with the newest remote record (post / reply / like),
  // so an author who posts or replies daily never decays. Authors that could
  // not be fetched stay absent = Active (never hidden as dormant).
  useEffect(() => {
    if (!isTauri()) return;
    const selfAuthorId = author?.authorId ?? null;
    const batch: string[] = [];
    const consider = (authorId: string | undefined | null): void => {
      if (
        typeof authorId !== 'string' ||
        authorId.length === 0 ||
        authorId === selfAuthorId ||
        presenceRequestedRef.current.has(authorId)
      ) {
        return;
      }
      presenceRequestedRef.current.add(authorId);
      batch.push(authorId);
    };
    for (const replies of remoteRepliesByParent.values()) {
      for (const reply of replies) consider(reply.authorId);
    }
    for (const record of remoteRecords) {
      if (record.kind === 'delete' || record.kind === 'purge') continue;
      consider(record.author);
    }
    if (batch.length === 0) return;
    void loadFeedProfileLastActive(batch, remoteRecords)
      .then((map) => {
        for (const authorId of batch) {
          if (!map.has(authorId)) presenceRequestedRef.current.delete(authorId);
        }
        if (map.size === 0) return;
        setPresenceLastActive((current) => {
          const next = new Map(current);
          for (const [authorId, at] of map) next.set(authorId, at);
          return next;
        });
      })
      .catch(() => {
        for (const authorId of batch) presenceRequestedRef.current.delete(authorId);
      });
  }, [remoteRepliesByParent, remoteRecords, author?.authorId]);
  const thread = useMemo(
    () => (selectedPost === null ? [] : threadCommentsFor(selectedPost)),
    [selectedPost, threadCommentsFor],
  );
  // Same rule for the thread: cached replies show at once; only an empty
  // thread waits for the first remote read (then swaps the skeleton out).
  const threadFirstLoadPending =
    !localLoaded || (thread.length === 0 && !remoteFirstReadSettled);
  // Comment counts for the visible feed cards, derived once per render.
  const replyCountByPost = useMemo(() => {
    const counts = new Map<string, number>();
    for (const post of visiblePosts) {
      counts.set(post.id, threadCommentsFor(post).length);
    }
    return counts;
  }, [visiblePosts, threadCommentsFor]);
  // Replies written on this device live in the local store; the bundled seeds
  // do not. Only the local ones follow the current profile (a seeded reply
  // belongs to another author and must keep its own name).
  const localCommentIds = useMemo(
    () => new Set(comments.map((comment) => comment.id)),
    [comments],
  );
  /**
   * Derived like state for a post: unique authors from `kind:"like"` records
   * targeting its canonical id, plus the dev seed baseline and any local-only
   * fallback press. Active (gold) when this identity's like record exists.
   */
  const derivedLikeState = useCallback(
    (postId: string): { liked: boolean; count: number } => {
      const canonicalId = canonicalIdFor(postId);
      const targetId = canonicalId ?? postId;
      const summary = summarizeRecordLikes(
        remoteRecords,
        targetId,
        author?.authorId ?? null,
      );
      const selfAuthorId = author?.authorId ?? null;
      const localLiked =
        likedIds.includes(postId) ||
        (canonicalId !== null && likedIds.includes(canonicalId));
      const seedBaseline = timelineSeedsEnabled()
        ? (TIMELINE_SEED_LIKE_COUNTS[postId] ?? 0)
        : 0;
      // While `selfAuthorId` is unresolved the remote like summary already
      // counts the self record as one anonymous author; adding a +1 bonus then
      // would double count. Only add the local-only bonus when the self is
      // known (or when no remote like exists at all).
      const localBonus =
        localLiked &&
        !summary.active &&
        (selfAuthorId !== null || summary.count === 0)
          ? 1
          : 0;
      return {
        liked: summary.active || localLiked,
        count: seedBaseline + summary.count + localBonus,
      };
    },
    [canonicalIdFor, remoteRecords, likedIds, author?.authorId],
  );
  /** Display like state: derived state with the optimistic press override. */
  const postLikeState = useCallback(
    (postId: string): { liked: boolean; count: number } => {
      const derived = derivedLikeState(postId);
      const override = likeOverride[postId];
      if (override === undefined) return derived;
      const count =
        derived.count +
        (override && !derived.liked ? 1 : !override && derived.liked ? -1 : 0);
      return { ...derived, liked: override, count };
    },
    [derivedLikeState, likeOverride],
  );
  // Own account display follows the local profile immediately, exactly like
  // the own avatar path (`resolvePostAvatar`): even while the Freenet profile
  // contract is still loading / null / retired_invalid, every own post and
  // reply renders the latest local name + @UID (never a stale placeholder).
  const effectiveProfiles = useMemo<Map<string, ProfileDisplay>>(() => {
    const selfId = author?.authorId;
    if (author === null || selfId === undefined) return profiles;
    // Cross-device rule: a fetched Freenet profile contract wins when local is
    // clean (not dirty) AND that entry actually carries a display value.
    if (!hasUnpublishedLocalProfileChanges()) {
      const remote = profiles.get(selfId);
      if (remote !== undefined) {
        const display = normalizeProfileDisplay(remote.name, remote.handle);
        if (display.name.length > 0 || display.handle.length > 0) {
          return profiles;
        }
      }
    }
    const local = normalizeProfileDisplay(author.name, author.handle);
    if (local.name.length === 0 && local.handle.length === 0) return profiles;
    const next = new Map(profiles);
    next.set(selfId, local);
    return next;
  }, [profiles, author, profileRevision]);
  // The thread header's author block, resolved once per render (the same rule
  // as a feed row: the fetched profile wins, the signed `handle` is the
  // fallback).
  const selectedPostDisplay =
    selectedPost === null ? null : postDisplay(selectedPost, effectiveProfiles);
  const canReply = clampTimelineComment(replyDraft).length > 0;
  const isDetail = selectedPost !== null;
  // Comments are open by default and closed only when a post explicitly
  // carries `commentsEnabled: false`.
  const selectedCommentsOpen = selectedPost?.commentsEnabled !== false;
  // Computed once for the thread view, exactly like a feed row: the label
  // feeds both the aria-label and the badge, and an empty label hides the
  // badge so the pill never shows a dangling "0".
  const detailLikeState =
    selectedPost === null ? null : postLikeState(selectedPost.id);
  const detailLiked = detailLikeState?.liked ?? false;
  const detailLikeCountLabel = formatMetricCount(detailLikeState?.count ?? 0);

  /** Release the pull indicator after a completed refresh. */
  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    },
    [],
  );

  /**
   * Diff the store against what is on screen and park anything new behind the
   * pill. Desktop only — on mobile the pull gesture owns the refresh.
   */
  const checkForNewPosts = useCallback(async () => {
    if (typeof window === 'undefined') return;
    const isDesktop =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches
        : true;
    if (!isDesktop) return;

    const result = await loadTimelineStateResult(authorIdRef.current);
    // A failed read must never wipe the parked state or fake "no new posts".
    if (!result.ok) return;
    const state = result.state;
    const known = new Set(localPostsRef.current.map((post) => post.id));
    const fresh = state.posts.filter((post) => !known.has(post.id));
    if (fresh.length === 0) {
      // Nothing is waiting any more (another tab undid its write, or the posts
      // were adopted): drop the parked snapshot so a later click cannot revive
      // a stale feed.
      pendingSnapshotRef.current = null;
      pendingLikesRef.current = [];
      setPendingCount(0);
      return;
    }

    pendingSnapshotRef.current = state.posts;
    pendingLikesRef.current = state.likedIds;
    setPendingCount(fresh.length);
  }, []);

  // Desktop poll + cross-tab sync. Neither touches the scroll position: new
  // posts wait behind the pill until the reader asks for them.
  useEffect(() => {
    const timer = setInterval(() => {
      void checkForNewPosts();
    }, NEW_POSTS_POLL_INTERVAL_MS);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== TIMELINE_STORAGE_KEY) return;
      void checkForNewPosts();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      clearInterval(timer);
      window.removeEventListener('storage', onStorage);
    };
  }, [checkForNewPosts]);

  /**
   * Adopt the parked posts: merge, re-sort, and glide back to the top.
   *
   * The snapshot alone is stale — a post published (or a like toggled) after
   * the pill appeared lives in React state and in storage, not in it — so the
   * store is read again and both sides are merged by id. Nothing the reader
   * did while the pill was waiting can be lost.
   */
  const showNewPosts = useCallback(() => {
    const snapshot = pendingSnapshotRef.current;
    const snapshotLikes = pendingLikesRef.current;
    const added = pendingCount;
    pendingSnapshotRef.current = null;
    pendingLikesRef.current = [];
    setPendingCount(0);
    if (snapshot === null) return;

    void (async () => {
      const result = await loadTimelineStateResult(authorIdRef.current);
      const state = result.ok ? result.state : null;
      const parked =
        state !== null && state.posts.length > 0 ? state.posts : snapshot;
      const likes =
        state !== null && state.likedIds.length > 0
          ? state.likedIds
          : snapshotLikes;

      setLocalPosts((current) => mergePostsById(current, parked));
      setLikedIds((current) => mergeLikedIds(likes, current));
      setNow(Date.now());
      setVisibleCount((count) => Math.max(count, INITIAL_VISIBLE_POSTS) + added);
      trace('home', 'new_posts_click', { added, total: parked.length });

      // Smooth scroll to the top so the newest post lands in view.
      try {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch {
        // Environments without smooth scrolling (jsdom included) simply stay put.
      }
    })();
  }, [pendingCount]);

  const triggerRefresh = useCallback(() => {
    refreshingRef.current = true;
    setIsRefreshing(true);
    void syncFromStorage();
    // Explicit pull-to-refresh re-arms the retired migration even after the
    // session auto-retry cap was reached.
    retiredMigrationAttemptsRef.current = 0;
    retiredMigrationExhaustedRef.current = false;
    startMigrationRef.current?.();
    // A pull is also the reader saying "try the network again": a disconnected
    // Freenet client retries IMMEDIATELY (the backoff is reset) instead of
    // waiting out its timer, and a connected one re-GETs the contract. Both
    // resolve quietly — the feed never waits on them.
    const client = freenetRef.current;
    if (client !== null) {
      void client.refresh().then((connected) => {
        setRemoteLoadFailed(!connected);
        setRemoteFirstReadSettled(true);
        trace('home', 'freenet_pull_refresh', { connected });
      });
    }
    trace('home', 'refresh', { posts: localPostsRef.current.length });
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      refreshingRef.current = false;
      setIsRefreshing(false);
    }, REFRESH_SETTLE_MS);
  }, [syncFromStorage]);

  // Opening a thread for a post older than the default window fetches that
  // UTC day on demand so its remote replies/parent load too.
  useEffect(() => {
    if (selectedPost === null || !freenetOnline) return;
    const day = utcDayLabel(selectedPost.createdAt);
    const recent = recentUtcDays(
      Date.now(),
      FREENET_TIMELINE_DEFAULT_RECENT_DAYS,
    );
    if (recent.includes(day) || loadedPastDaysRef.current.has(day)) return;
    const client = freenetRef.current;
    if (client === null) return;
    loadedPastDaysRef.current.add(day);
    void client
      .loadDay(day)
      .then((records) => {
        if (records.length > 0) adoptRemoteRecords(records);
        else loadedPastDaysRef.current.delete(day);
      })
      .catch(() => {
        loadedPastDaysRef.current.delete(day);
      });
  }, [selectedPost, adoptRemoteRecords, freenetOnline]);

  // Pull to refresh. Native (non-passive) touch listeners so the drag can call
  // `preventDefault()` and stop the browser's own overscroll/refresh gesture.
  useEffect(() => {
    // Pull-to-refresh belongs to the feed; the detail view is not a list.
    if (isDetail) return;
    const node = rootRef.current;
    if (node === null) return;

    const resetPull = () => {
      pullStartYRef.current = null;
      pullDistanceRef.current = 0;
      setPullDistance(0);
    };

    const handleStart = (event: TouchEvent) => {
      if (refreshingRef.current) return;
      // Only a feed that is already scrolled to the very top may be pulled.
      if (window.scrollY > 0) return;
      const touch = event.touches[0];
      if (touch === undefined) return;
      pullStartYRef.current = touch.clientY;
    };

    const handleMove = (event: TouchEvent) => {
      const start = pullStartYRef.current;
      if (start === null) return;
      const touch = event.touches[0];
      if (touch === undefined) return;
      const delta = touch.clientY - start;
      if (delta <= 0) {
        pullDistanceRef.current = 0;
        setPullDistance(0);
        return;
      }
      if (event.cancelable) event.preventDefault();
      const next = Math.min(delta, PULL_REFRESH_MAX);
      pullDistanceRef.current = next;
      setPullDistance(next);
    };

    const handleEnd = () => {
      if (pullStartYRef.current === null) return;
      const distance = pullDistanceRef.current;
      resetPull();
      if (distance >= PULL_REFRESH_THRESHOLD) triggerRefresh();
    };

    node.addEventListener('touchstart', handleStart, { passive: true });
    node.addEventListener('touchmove', handleMove, { passive: false });
    node.addEventListener('touchend', handleEnd);
    node.addEventListener('touchcancel', handleEnd);
    return () => {
      node.removeEventListener('touchstart', handleStart);
      node.removeEventListener('touchmove', handleMove);
      node.removeEventListener('touchend', handleEnd);
      node.removeEventListener('touchcancel', handleEnd);
    };
  // `onboardingGate` belongs in the deps: while the gate is checking the
  // component renders nothing, so `rootRef.current` is null on the first run
  // and the listeners must re-attach when the feed actually mounts.
  }, [triggerRefresh, isDetail, onboardingGate]);

  // Infinite scroll: watch the sentinel that trails the last rendered post and
  // append the next (older) page when it comes into view.
  useEffect(() => {
    if (!hasMore) return;
    const node = sentinelRef.current;
    if (node === null) return;
    if (typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisibleCount((count) => count + LOAD_MORE_STEP);
        trace('home', 'load_more', { step: LOAD_MORE_STEP });
      },
      { rootMargin: '200px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  // Same gate dependency as pull-to-refresh: the sentinel only exists once the
  // feed renders. `firstLoadPending` matters too: while the skeleton is up the
  // sentinel is not mounted, so the observer has to attach when the real list
  // replaces it.
  }, [hasMore, visibleCount, onboardingGate, firstLoadPending]);

  const persist = useCallback(
    (posts: TimelinePost[], likes: string[], replies: TimelineComment[]) => {
      writeTimelineState({
        schemaVersion: 1,
        posts,
        likedIds: likes,
        comments: replies,
      });
    },
    [],
  );

  /**
   * Best-effort mirror of a local post onto the Freenet contract. The local
   * write is already committed by the time this runs, so a failure (no node, a
   * dropped socket) is silently ignored instead of rolling the publish back.
   *
   * Signing is done in Rust (docs §10.3/§10.4): the JS layer never builds the
   * canonical payload, it hands over the public fields and publishes the wire
   * post the identity command returns. The handle comes from the profile
   * contract (the single source of truth, mirrored into the local cache the
   * author row was written from). Without an unlocked identity the post stays
   * local-only — no toast, just a `freenet_publish_no_identity` trace.
   */
  const publishToFreenet = useCallback(
    (post: TimelinePost) => {
      void (async () => {
        const handle = post.authorHandle.trim() || '@unknown';
        const name = post.authorName.trim() || handle;
        const result = await publishTimelinePost(
          {
            message: post.message,
            name,
            handle,
            createdAt: post.createdAt,
            localId: post.id,
            commentsEnabled: post.commentsEnabled === true,
          },
          {
            client: freenetRef.current,
            fetchStatus: fetchFreenetIdentityStatus,
            signRecord: signFreenetTimelineRecord,
            queueRecord: (entry) =>
              enqueuePendingFreenetRecord(entry.record, entry.day),
          },
        );
        const signed = result.record;
        if (signed === null) {
          trace(
            'home',
            result.reason === 'no-identity'
              ? 'freenet_publish_no_identity'
              : 'freenet_sign_failed',
            { postId: post.id, reason: result.reason ?? null },
          );
          return;
        }
        rememberCanonical(post.id, signed.id, signed.author);
        recordOwnSignedPost(signed);
        recordOwnRecordId(signed.id);
        setLocalPosts((current) =>
          current.map((item) =>
            item.id === post.id ? { ...item, authorId: signed.author } : item,
          ),
        );
        rememberLocalAuthorId(post.id, signed.author);
        const day = utcDayLabel(signed.created_at);
        trace('home', 'freenet_publish', {
          postId: post.id,
          published: result.published,
          queued: result.queued ?? false,
          day,
          reason: result.reason ?? null,
        });
        if (result.published) {
          void publishOwnPersonBundle({ likedPostIds: ownLikedPostIds() });
        }
      })();
    },
    [rememberCanonical, ownLikedPostIds],
  );

  /**
   * Best-effort daily reply publish: signs a `reply` record carrying the
   * inline `reply_to_copy` snapshot and publishes to the parent's UTC day.
   */
  const publishReplyToFreenet = useCallback(
    (
      comment: TimelineComment,
      parentPost: TimelinePost,
      parentCanonicalId: string | null,
      handle: string,
    ) => {
      if (parentCanonicalId === null) {
        trace('home', 'freenet_reply_local_only', { commentId: comment.id });
        return;
      }
      const parentHandle = parentPost.authorHandle.trim() || '@unknown';
      const replyToCopy: FreenetReplyToCopy = {
        id: parentCanonicalId,
        author: parentPost.authorId ?? '',
        name: parentPost.authorName.trim() || parentHandle,
        handle: parentHandle,
        message: parentPost.message,
        created_at: parentPost.createdAt,
      };
      if (replyToCopy.author.length === 0) {
        trace('home', 'freenet_reply_local_only', {
          commentId: comment.id,
          reason: 'unknown-parent-author',
        });
        return;
      }
      void (async () => {
        const result = await publishTimelineReply(
          {
            parentCanonicalId,
            replyToCopy,
            message: comment.text,
            name: comment.author.name.trim() || handle,
            handle,
            createdAt: comment.createdAt,
            localId: comment.id,
          },
          {
            client: freenetRef.current,
            fetchStatus: fetchFreenetIdentityStatus,
            signRecord: signFreenetTimelineRecord,
            queueRecord: (entry) =>
              enqueuePendingFreenetRecord(entry.record, entry.day),
          },
        );
        if (result.signed !== null) {
          recordOwnRecordId(result.signed.id);
        }
        // Published now OR durably queued: the reply is persisted, so the
        // wire id / canonical map must be saved immediately (an offline reply
        // would otherwise lose its wire id and duplicate after a restart).
        const persisted =
          result.signed !== null &&
          (result.published || result.queued === true);
        if (persisted && result.signed !== null) {
          const signed = result.signed;
          const enriched: TimelineComment = {
            ...comment,
            authorId: signed.author,
            wireId: signed.id,
            sig: signed.sig,
            pubkey: signed.pubkey,
          };
          setComments((current) =>
            current.map((item) => (item.id === comment.id ? enriched : item)),
          );
          upsertLocalTimelineComment(enriched);
          rememberLocalAuthorId(comment.id, signed.author);
          rememberCanonical(comment.id, signed.id, signed.author);
          recordOwnSignedPost(signed);
          if (result.published) {
            void publishOwnPersonBundle({ likedPostIds: ownLikedPostIds() });
          }
        }
        trace('home', 'freenet_reply_publish', {
          commentId: comment.id,
          wireId: persisted ? (result.signed?.id ?? null) : null,
          published: result.published,
          queued: result.queued ?? false,
          reason: result.reason ?? null,
        });
      })();
    },
    [ownLikedPostIds, rememberCanonical],
  );

  const handlePublish = useCallback(
    (event: React.SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (author === null) return;
      const postAuthor = storableAuthor(author);
      if (isTauri()) {
        // Desktop: persist to SQLite and adopt the DB-assigned id so likes and
        // the detail view stay keyed to the persisted row. No cross-tab merge
        // is needed (a single desktop window has no second tab writing).
        void (async () => {
          const created = await createPostDb(
            draft,
            postAuthor,
            Date.now(),
            commentsOptIn === true,
          );
          if (created === null) return;
          const post: TimelinePost = {
            ...created,
            commentsEnabled: commentsOptIn === true,
          };
          setLocalPosts((current) => mergePostsById([post], current));
          pendingSnapshotRef.current = null;
          pendingLikesRef.current = [];
          setPendingCount(0);
          setDraft('');
          setCommentsOptIn(false);
          setVisibleCount((count) => count + 1);
          trace('home', 'post_publish', {
            postId: post.id,
            length: post.message.length,
            author: post.authorName,
            commentsEnabled: post.commentsEnabled !== false,
            totalPosts: localPostsRef.current.length + 1,
          });
          publishToFreenet(post);
        })();
        return;
      }
      const created = createTimelinePost(draft, postAuthor);
      if (created === null) return;
      const post: TimelinePost = {
        ...created,
        commentsEnabled: commentsOptIn === true,
      };
      // Fold in whatever the store holds (a cross-tab write parked behind the
      // pill, a like from another tab) so publishing never clobbers it.
      const state = readTimelineState();
      const next = [post, ...mergePostsById(localPosts, state.posts)];
      const likes = mergeLikedIds(likedIds, state.likedIds);
      const replies = mergeCommentsById(comments, state.comments);
      setLocalPosts(next);
      setLikedIds(likes);
      setComments(replies);
      persist(next, likes, replies);
      // The pill's snapshot is now stale and its posts are on screen: retire it
      // instead of letting a later click restore an older feed.
      pendingSnapshotRef.current = null;
      pendingLikesRef.current = [];
      setPendingCount(0);
      setDraft('');
      setCommentsOptIn(false);
      // Keep every already-visible post on screen: the new one adds a row at
      // the top of the page window.
      setVisibleCount((count) => count + 1);
      trace('home', 'post_publish', {
        postId: post.id,
        length: post.message.length,
        author: post.authorName,
        commentsEnabled: post.commentsEnabled !== false,
        totalPosts: next.length,
      });
      publishToFreenet(post);
    },
    [author, draft, localPosts, likedIds, comments, persist, publishToFreenet, commentsOptIn],
  );

  /**
   * Local-only like fallback (dev seeds, unpublished local posts, offline, or
   * no identity). Updates the legacy liked-id store so the press is not lost;
   * the v3 migration carries canonical ids into the LikeSet later.
   */
  const toggleFallbackLike = useCallback(
    async (postId: string, nextLiked: boolean): Promise<void> => {
      const run = fallbackLikeQueueRef.current.then(async () => {
        if (isTauri()) {
          const selfAuthorId = authorIdRef.current ?? null;
          const canonical =
            canonicalIdFor(postId) ?? (isCanonicalIdHex(postId) ? postId : null);
          const base = likedIdsRef.current;
          const next = nextLiked
            ? base.includes(postId)
              ? base
              : [...base, postId]
            : base.filter((id) => id !== postId);
          // Normalized like table: survives a corrupt/blocked legacy KV value.
          if (selfAuthorId !== null && canonical !== null) {
            await rememberTimelineLike({
              targetWireId: canonical,
              authorId: selfAuthorId,
              createdAt: Date.now(),
            });
          }
          const saved = await writeLikedIdsDb(next);
          if (!saved) {
            // Corrupt/quarantined KV: keep the like in memory + timeline_likes
            // instead of silently dropping the press.
            trace('home', 'like_kv_write_skipped', { postId });
          }
          likedIdsRef.current = next;
          setLikedIds(next);
          pendingSnapshotRef.current = null;
          pendingLikesRef.current = [];
          setPendingCount(0);
          trace('home', 'like_toggle', {
            postId,
            liked: next.includes(postId),
            likes: next.length,
          });
          return;
        }
        const state = readTimelineState();
        const merged = mergeLikedIds(likedIdsRef.current, state.likedIds);
        const next = nextLiked
          ? merged.includes(postId)
            ? merged
            : [...merged, postId]
          : merged.filter((id) => id !== postId);
        // A like is a full-state write, so replies written in another tab have
        // to be merged in as well or they would be clobbered by the React copy.
        const replies = mergeCommentsById(comments, state.comments);
        likedIdsRef.current = next;
        setLikedIds(next);
        setComments(replies);
        persist(mergePostsById(localPosts, state.posts), next, replies);
        // Same reason as publishing: a like is a write, so the parked snapshot
        // would no longer match the store.
        pendingSnapshotRef.current = null;
        pendingLikesRef.current = [];
        setPendingCount(0);
        trace('home', 'like_toggle', {
          postId,
          liked: next.includes(postId),
          likes: next.length,
        });
      });
      fallbackLikeQueueRef.current = run.catch(() => undefined);
      await run;
    },
    [canonicalIdFor, comments, localPosts, persist],
  );

  /** Replace the local liked-id fallback list and persist it on both runtimes. */


  const clearLikeOverride = useCallback((postId: string) => {
    setLikeOverride((current) => {
      if (!(postId in current)) return current;
      const next = { ...current };
      delete next[postId];
      return next;
    });
  }, []);

  const markLikeBusy = useCallback((postId: string, busy: boolean) => {
    if (busy) likeBusyRef.current.add(postId);
    else likeBusyRef.current.delete(postId);
    setLikeBusy((current) => {
      const next = { ...current };
      if (busy) next[postId] = true;
      else delete next[postId];
      return next;
    });
  }, []);

  /** Record one reaction observation once per session (fail-soft, Tauri only). */
  const recordReactionOnce = useCallback(
    (
      targetWireId: string,
      kind: 'like' | 'comment',
      direction: 'given' | 'received',
      authorId?: string | null,
      createdAt?: number,
    ) => {
      if (targetWireId.length === 0) return;
      const key = `${kind}:${direction}:${targetWireId}:${authorId ?? ''}`;
      if (recordedReactionRef.current.has(key)) return;
      recordedReactionRef.current.add(key);
      void recordTimelineReactionDb({
        targetWireId,
        kind,
        direction,
        authorId: authorId ?? null,
        ...(createdAt !== undefined ? { createdAt } : {}),
      });
    },
    [],
  );

  const toggleLike = useCallback(
    (postId: string) => {
      if (likeBusyRef.current.has(postId)) return;
      const canonicalId = canonicalIdFor(postId);
      const selfAuthorId = author?.authorId ?? null;
      const targetPost = feed.find((post) => post.id === postId) ?? null;
      const targetAuthorId = targetPost?.authorId ?? null;
      // Append-only likes: an already-active like cannot be retracted, so a
      // press is a no-op (no toggle, no error, the button stays gold).
      if (derivedLikeState(postId).liked) {
        trace('home', 'like_already_active', { postId });
        return;
      }
      if (
        canonicalId !== null &&
        selfAuthorId !== null &&
        author !== null &&
        freenetRef.current !== null
      ) {
        const derived = derivedLikeState(postId);
        // Like records are append-only: pressing an already-active like cannot
        // retract it, so it is a no-op (the button stays gold).
        if (derived.liked) {
          trace('home', 'freenet_like_already_active', { postId });
          return;
        }
        recordReactionOnce(
          canonicalId,
          'like',
          'given',
          targetAuthorId,
          Date.now(),
        );
        setLikeOverride((current) => ({ ...current, [postId]: true }));
        markLikeBusy(postId, true);
        const run = likeQueueRef.current
          .then(async () => {
            const client = freenetRef.current;
            const handle = author.handle.trim() || '@unknown';
            const result = await publishTimelineLike(
              {
                targetId: canonicalId,
                ...(targetPost !== null
                  ? { targetCreatedAt: targetPost.createdAt }
                  : {}),
                name: author.name.trim() || handle,
                handle,
                createdAt: Date.now(),
              },
              {
                client,
                fetchStatus: fetchFreenetIdentityStatus,
                signRecord: signFreenetTimelineRecord,
                queueRecord: (entry) =>
                  enqueuePendingFreenetRecord(entry.record, entry.day),
              },
            );
            if (result.record !== null) {
              recordOwnRecordId(result.record.id);
            }
            if (result.published && result.record !== null) {
              const record = result.record;
              setRemoteRecords((current) => mergeRemoteRecords(current, [record]));
              clearLikeOverride(postId);
              trace('home', 'freenet_like_publish', { postId, liked: true });
              void publishOwnPersonBundle({ likedPostIds: ownLikedPostIds() });
            } else if (result.reason === 'queued') {
              // Queued in the durable publish store: the record will arrive on
              // flush; keep the local fallback so the press is not lost.
              clearLikeOverride(postId);
              await toggleFallbackLike(postId, true);
            } else {
              trace('home', 'freenet_like_publish_failed', {
                postId,
                reason: result.reason ?? 'unknown',
              });
              clearLikeOverride(postId);
              await toggleFallbackLike(postId, true);
            }
          })
          .catch(async (error: unknown) => {
            trace('home', 'freenet_like_publish_failed', {
              postId,
              reason: error instanceof Error ? error.message : String(error),
            });
            clearLikeOverride(postId);
            await toggleFallbackLike(postId, true);
          })
          .finally(() => {
            markLikeBusy(postId, false);
          });
        likeQueueRef.current = run;
        return;
      }
      const state = isTauri() ? null : readTimelineState();
      const merged = mergeLikedIds(likedIdsRef.current, state?.likedIds ?? []);
      const nextLiked = !merged.includes(postId);
      if (nextLiked) {
        recordReactionOnce(
          canonicalId ?? postId,
          'like',
          'given',
          targetAuthorId,
          Date.now(),
        );
      }
      void toggleFallbackLike(postId, nextLiked);
    },
    [
      author,
      canonicalIdFor,
      clearLikeOverride,
      derivedLikeState,
      feed,
      markLikeBusy,
      ownLikedPostIds,
      recordReactionOnce,
      toggleFallbackLike,
    ],
  );

  /**
   * Delete one post or reply (owner-only moderation).
   *
   * 1. Tombstone the row on this device immediately (optimistic removal from
   *    the feed / thread; persisted so a reload before the network marker lands
   *    does not bring it back).
   * 2. Publish a signed `delete` record to the SAME UTC day as the target (the
   *    chunk that holds that record — exactly how likes/replies pick their day).
   *    A local-only row (no canonical wire id yet) has nothing to publish.
   * 3. On failure, roll the tombstone back (row returns) and raise an error toast.
   */
  const deleteTimelineEntry = useCallback(
    (entry: {
      ids: string[];
      localId: string | null;
      canonicalId: string | null;
      targetCreatedAt: number;
    }) => {
      if (entry.ids.length === 0) return;
      const selfAuthorId = author?.authorId ?? authorIdRef.current ?? null;
      // Contract moderation is keyed on the embedded owner identity. Never
      // enqueue a delete the contract would reject.
      if (selfAuthorId !== FREENET_OWNER_AUTHOR_ID) {
        trace('home', 'timeline_delete_unauthorized', { ids: entry.ids });
        return;
      }
      const tombstone = entry.ids;
      const localId = entry.localId;
      const wireId = entry.canonicalId;
      const recordId = localId ?? wireId;
      const applyDeleted = (deleted: boolean) => {
        const current = deletedIdsRef.current;
        const next = deleted
          ? [...current, ...tombstone.filter((id) => !current.includes(id))]
          : current.filter((id) => !tombstone.includes(id));
        deletedIdsRef.current = next;
        setDeletedIds(next);
        writeDeletedTimelineIds(next);
      };
      applyDeleted(true);
      trace('home', 'timeline_delete', {
        ids: entry.ids,
        canonicalId: entry.canonicalId,
      });
      const handle = author?.handle.trim() || '@unknown';
      const name = author?.name.trim() || handle;
      const client = freenetRef.current;
      void (async () => {
        // Local row: SQLite soft delete + tombstone + outbox cancel in one tx.
        if (isTauri() && localId !== null && selfAuthorId !== null) {
          try {
            await deleteLocalTimelineEntry({
              recordId: localId,
              wireId,
              authorId: selfAuthorId,
            });
          } catch (error) {
            trace('home', 'timeline_delete_local_failed', {
              recordId: localId,
              reason: error instanceof Error ? error.message : String(error),
            });
            applyDeleted(false);
            toast.error(t.deleteFailed);
            return;
          }
          setLocalPosts((current) => current.filter((p) => p.id !== localId));
          setComments((current) => current.filter((c) => c.id !== localId));
        }
        // Cancel any unsent queued publish so it cannot resurrect as a ghost.
        for (const id of [localId, wireId]) {
          if (typeof id !== 'string' || id.length === 0) continue;
          try {
            await client?.cancelPendingRecord(id);
          } catch {
            // Best effort: the local tombstone already hides the row.
          }
        }
        // Local-only row: nothing to publish, so also drop it from the persisted
        // local store (a tombstone alone would vanish with the storage quota or
        // a cleared cache and the row would come back on reload).
        if (wireId === null) {
          setLocalPosts((current) => {
            const next = current.filter((p) => !tombstone.includes(p.id));
            if (next.length === current.length) return current;
            persist(next, likedIdsRef.current, commentsRef.current);
            return next;
          });
          setComments((current) => {
            const next = current.filter((c) => !tombstone.includes(c.id));
            if (next.length === current.length) return current;
            persist(localPostsRef.current, likedIdsRef.current, next);
            return next;
          });
          return;
        }

        const rollback = async () => {
          if (isTauri() && recordId !== null && selfAuthorId !== null) {
            try {
              await rollbackLocalTimelineTombstone(recordId, selfAuthorId, wireId);
            } catch {
              // Tombstone rollback failed: the local deleted-id list still drops it.
            }
          }
          applyDeleted(false);
          // The optimistic filter removed the local row from state; reload the
          // restored SQLite row so it reappears immediately.
          if (isTauri()) {
            await syncFromStorage();
          }
        };
        try {
          const result = await publishTimelineDelete(
            {
              targetId: wireId,
              targetCreatedAt: entry.targetCreatedAt,
              name,
              handle,
              createdAt: Date.now(),
              ...(localId !== null ? { localId } : {}),
            },
            {
              client,
              fetchStatus: fetchFreenetIdentityStatus,
              signRecord: signFreenetTimelineRecord,
              queueRecord: (pending) =>
                enqueuePendingFreenetRecord(pending.record, pending.day),
            },
          );
          if (result.record !== null) {
            recordOwnRecordId(result.record.id);
          }
          // Published now, or durably queued for the pending flusher: the delete
          // marker is on its way, so the optimistic removal stands.
          if (result.published || result.queued === true) {
            if (result.published && result.record !== null) {
              const record = result.record;
              setRemoteRecords((current) => mergeRemoteRecords(current, [record]));
            }
            trace('home', 'timeline_delete_publish', {
              canonicalId: entry.canonicalId,
              published: result.published,
              queued: result.queued ?? false,
            });
            return;
          }
          // Explicit rejection: roll the tombstone back so the row returns.
          trace('home', 'timeline_delete_failed', {
            canonicalId: entry.canonicalId,
            reason: result.reason ?? 'unknown',
          });
          await rollback();
          toast.error(t.deleteFailed);
        } catch (error: unknown) {
          trace('home', 'timeline_delete_failed', {
            canonicalId: entry.canonicalId,
            reason: error instanceof Error ? error.message : String(error),
          });
          await rollback();
          toast.error(t.deleteFailed);
        }
      })();
    },
    [author, syncFromStorage, t.deleteFailed],
  );

  const handleDeletePost = useCallback(
    (post: TimelinePost) => {
      const canonical =
        post.wireId !== undefined && isCanonicalIdHex(post.wireId)
          ? post.wireId
          : canonicalIdFor(post.id);
      const localId = isCanonicalIdHex(post.id) ? null : post.id;
      deleteTimelineEntry({
        ids:
          canonical !== null && canonical !== post.id
            ? [post.id, canonical]
            : [post.id],
        localId,
        canonicalId: canonical,
        targetCreatedAt: post.createdAt,
      });
    },
    [canonicalIdFor, deleteTimelineEntry],
  );

  const handleDeleteComment = useCallback(
    (comment: TimelineComment) => {
      const canonical =
        comment.wireId !== undefined && isCanonicalIdHex(comment.wireId)
          ? comment.wireId
          : isCanonicalIdHex(comment.id)
            ? comment.id
            : canonicalIdFor(comment.id);
      const localId = isCanonicalIdHex(comment.id) ? null : comment.id;
      deleteTimelineEntry({
        ids:
          canonical !== null && canonical !== comment.id
            ? [comment.id, canonical]
            : [comment.id],
        localId,
        canonicalId: canonical,
        // Replies are stored on the PARENT post's UTC day (same rule as
        // publishTimelineReply), so the delete marker must target that day.
        targetCreatedAt:
          selectedPost?.createdAt ??
          comment.replyToCopy?.created_at ??
          comment.createdAt,
      });
    },
    [canonicalIdFor, deleteTimelineEntry, selectedPost],
  );

  // Note: replies live in the post detail view — the feed's "Comment" button
  // opens that post's thread, so the button never lands on a dead end.
  const openPost = useCallback(
    (postId: string) => {
      // Re-entry guard: a double click (or a double Enter) must not stack a
      // second thread entry — Back would then need two presses to leave the
      // thread. `selectedPostId` covers the second click of a rendered pair and
      // `threadHistoryAction` covers two opens in the SAME event batch, where
      // the re-render has not landed yet.
      if (selectedPostId !== null) return;
      setReplyDraft('');
      setSelectedPostId(postId);
      // Local activity record: the detail view was opened (fail-soft).
      void recordTimelineViewDb(canonicalIdFor(postId) ?? postId);
      trace('home', 'post_open', { postId });
      // Give the browser's Back button AND the title bar's ← the same meaning as
      // the header control: the entry carries the title-bar cursor too.
      try {
        const next = timelineHistoryState(window.history.state, postId);
        if (threadHistoryAction(window.history.state) === 'replace') {
          window.history.replaceState(next, '');
        } else {
          window.history.pushState(next, '');
        }
      } catch {
        // History is unavailable in some embeddings; the back button still works.
      }
      // This write is not a navigation: no `popstate` and no `astro:page-load`
      // follows, so the title bar would keep painting the PREVIOUS entry (←
      // stayed `aria-disabled` right after the thread opened, and on desktop
      // that is the only exit). Announce the change so it re-reads the entry.
      window.dispatchEvent(new CustomEvent(HISTORY_CHANGED_EVENT));
    },
    [selectedPostId, canonicalIdFor],
  );

  const closePost = useCallback(() => {
    trace('home', 'post_close', { postId: selectedPostId });
    setSelectedPostId(null);
    setReplyDraft('');
    // `openPost` pushed a history entry so the browser Back button could leave
    // the thread. Closing from the header control has to consume that entry,
    // otherwise it stays behind and Back only appears to do nothing.
    if (hasTimelineHistoryEntry()) {
      try {
        window.history.back();
      } catch {
        // History is unavailable in some embeddings; the state is cleared.
      }
    }
  }, [selectedPostId]);

  // Browser back / forward (and the hardware back gesture) show the view the
  // ENTRY describes: a state carrying `enteiTimelinePost` is that post's thread,
  // anything else is the feed. Clearing the id unconditionally (the previous
  // behaviour) made the title bar's → land on "feed markup, thread entry in the
  // history": the screen showed the feed while Back still left the page.
  // `selectedPost` is derived from the id, so a marker for a post that is gone
  // renders the feed and never a stale post.
  useEffect(() => {
    const onPopState = () => {
      const marker = readTimelinePostMarker();
      const restored =
        marker !== null && feed.some((post) => post.id === marker)
          ? marker
          : null;
      setSelectedPostId(restored);
      setReplyDraft('');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [feed]);

  const handleReply = useCallback(
    (event: React.SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (author === null || selectedPostId === null || selectedPost === null) {
        return;
      }
      // Comments are open by default; only an explicit `false` closes a post.
      if (selectedPost.commentsEnabled === false) return;
      const replyAuthor = storableAuthor(author);
      const parentCanonicalId = canonicalIdFor(selectedPostId);
      if (isTauri()) {
        void (async () => {
          // Wave 1E removed the parent_id FK: replies to remote (canonical)
          // parents persist in SQLite too, so a cleared localStorage still
          // restores them via `loadTimelineCommentsForParents`.
          let comment = await createReplyDb(selectedPostId, replyDraft, replyAuthor);
          if (comment === null) {
            // Fallback when SQLite is unavailable: keep the reply locally.
            comment = createTimelineComment(selectedPostId, replyDraft, replyAuthor);
            if (comment !== null) upsertLocalTimelineComment(comment);
          }
          if (comment === null) return;
          setComments((current) => mergeCommentsById(current, [], comment));
          setReplyDraft('');
          setNow(Date.now());
          recordReactionOnce(
            parentCanonicalId ?? selectedPostId,
            'comment',
            'given',
            selectedPost.authorId ?? null,
            comment.createdAt,
          );
          trace('home', 'comment_publish', {
            postId: selectedPostId,
            commentId: comment.id,
            length: comment.text.length,
            replies:
              comments.filter((item) => item.postId === selectedPostId).length + 1,
          });
          publishReplyToFreenet(comment, selectedPost, parentCanonicalId, replyAuthor.handle);
        })();
        return;
      }
      const comment = createTimelineComment(selectedPostId, replyDraft, replyAuthor);
      if (comment === null) return;
      // Fold in whatever the store holds so a cross-tab reply is never dropped.
      const state = readTimelineState();
      const next = mergeCommentsById(comments, state.comments, comment);
      setComments(next);
      setReplyDraft('');
      persist(mergePostsById(localPosts, state.posts), mergeLikedIds(likedIds, state.likedIds), next);
      setNow(Date.now());
      recordReactionOnce(
        parentCanonicalId ?? selectedPostId,
        'comment',
        'given',
        selectedPost.authorId ?? null,
        comment.createdAt,
      );
      trace('home', 'comment_publish', {
        postId: selectedPostId,
        commentId: comment.id,
        length: comment.text.length,
        replies: next.filter((item) => item.postId === selectedPostId).length,
      });
      publishReplyToFreenet(comment, selectedPost, parentCanonicalId, replyAuthor.handle);
    },
    [
      author,
      selectedPostId,
      selectedPost,
      replyDraft,
      comments,
      localPosts,
      likedIds,
      persist,
      canonicalIdFor,
      publishReplyToFreenet,
      recordReactionOnce,
    ],
  );

  // Local activity record (§2.3): comments and likes RECEIVED from other
  // authors. Each observation is sent at most once per session and the helper
  // fails silently outside Tauri or when the DB command is unavailable.
  useEffect(() => {
    const selfAuthorId = author?.authorId ?? null;
    if (selfAuthorId === null) return;
    for (const [postId, replies] of remoteRepliesByParent) {
      for (const reply of replies) {
        const actor = reply.authorId;
        if (typeof actor !== 'string' || actor.length === 0 || actor === selfAuthorId) {
          continue;
        }
        recordReactionOnce(postId, 'comment', 'received', actor, reply.createdAt);
      }
    }
  }, [remoteRepliesByParent, author?.authorId, recordReactionOnce]);

  useEffect(() => {
    const selfAuthorId = author?.authorId ?? null;
    if (selfAuthorId === null) return;
    const feedCanonicalIds = new Set<string>();
    for (const post of feed) {
      feedCanonicalIds.add(canonicalIdFor(post.id) ?? post.id);
    }
    for (const record of remoteRecords) {
      if (record.kind !== 'like' || record.author === selfAuthorId) continue;
      const targetId = record.parent ?? '';
      if (!feedCanonicalIds.has(targetId)) continue;
      recordReactionOnce(targetId, 'like', 'received', record.author, record.created_at);
    }
  }, [
    remoteRecords,
    feed,
    canonicalIdFor,
    author?.authorId,
    recordReactionOnce,
  ]);

  // Learn local-row → canonical-id mappings from the network echo of our own
  // posts (covers posts migrated or published in an earlier session).
  useEffect(() => {
    const selfAuthorId = author?.authorId;
    if (selfAuthorId === undefined) return;
    for (const remote of remoteTopLevel) {
      if (remote.authorId !== selfAuthorId || !isCanonicalIdHex(remote.id)) {
        continue;
      }
      const local = localPosts.find(
        (post) =>
          post.createdAt === remote.createdAt && post.message === remote.message,
      );
      if (local !== undefined && canonicalIdFor(local.id) === null) {
        rememberCanonical(local.id, remote.id);
      }
    }
  }, [remoteTopLevel, localPosts, author?.authorId, canonicalIdFor, rememberCanonical]);

  const indicatorHeight = isRefreshing ? 44 : pullDistance;
  const pullState = isRefreshing
    ? 'refreshing'
    : pullDistance >= PULL_REFRESH_THRESHOLD
      ? 'ready'
      : 'idle';
  const isContractOwner = author?.authorId === FREENET_OWNER_AUTHOR_ID;

  // Never paint the feed (or the Home chrome inside it) while the first-run
  // probe is in flight or a redirect is underway: no flash of Home before
  // onboarding.
  if (onboardingGate !== 'show') return null;

  return (
    <section
      className={
        isDetail
          ? 'entei-timeline-root entei-timeline-root--detail'
          : 'entei-timeline-root'
      }
      aria-labelledby="entei-timeline-heading"
      ref={rootRef}
    >
      {/* The Home page has no other top-level heading, so the (visually
          hidden) feed heading is the page h1 — exactly one h1 per page. */}
      <h1 className="entei-sr-only" id="entei-timeline-heading">
        {t.heading}
      </h1>

      {isDetail && selectedPost !== null ? (
        /* ===== POST DETAIL (thread) ===== */
        <div className="entei-timeline-detail">
          {/* Sticky thread header: the Back card fills the 44px avatar column
              and the title starts on the content column, so the header reads
              as part of the same grid as the post below it. */}
          <div className="entei-timeline-detail-head">
            <button
              type="button"
              className="entei-timeline-back"
              onClick={closePost}
              aria-label={t.backAriaLabel}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
            <h2 className="entei-timeline-detail-title">{t.postTitle}</h2>
          </div>

          {/* The focused post reuses the feed card DOM verbatim
              (`post-open` grid + `post-actions` row) so opening a post never
              moves the avatar, the author block or the three action pills.
              Only the behaviour differs: there is nowhere further to open, so
              no role/tabIndex/onClick here. */}
          <article className="entei-timeline-detail-post">
            <div className="entei-timeline-post-open">
              <HexAvatar className="entei-timeline-avatar" src={avatarFor(selectedPost)} />
              <div className="entei-timeline-post-main">
                <span className="entei-timeline-author">
                  <span className="entei-timeline-author-name">
                    {selectedPostDisplay?.name ?? ''}
                  </span>
                  <span className="entei-timeline-author-meta">
                    <span className="entei-timeline-author-handle">
                      {selectedPostDisplay?.handle ?? ''}
                    </span>
                    {now !== null && (
                      <>
                        <span
                          className="entei-timeline-author-dot"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <time
                          className="entei-timeline-time"
                          dateTime={new Date(selectedPost.createdAt).toISOString()}
                        >
                          {formatRelativeTime(selectedPost.createdAt, now, locale)}
                        </time>
                      </>
                    )}
                  </span>
                </span>

                <p className="entei-timeline-detail-body">
                  {selectedPost.message}
                </p>
              </div>
            </div>

            {isContractOwner && (
              <PostOptionsMenu
                ariaLabel={t.postOptionsAriaLabel}
                deleteLabel={t.deleteAction}
                onDelete={() => handleDeletePost(selectedPost)}
              />
            )}

            <div className="entei-timeline-post-actions">
                {/* Already inside the thread: show the comment count like the
                    feed card does, but inert — there is nowhere further to go. */}
                <button
                  type="button"
                  className="entei-timeline-action"
                  aria-label={actionLabel(
                    t.actionComment,
                    formatMetricCount(thread.length),
                  )}
                  title={selectedCommentsOpen ? undefined : t.commentsClosedNotice}
                  aria-description={
                    selectedCommentsOpen ? undefined : t.commentsClosedNotice
                  }
                  aria-describedby={
                    selectedCommentsOpen
                      ? undefined
                      : 'entei-timeline-comments-closed-detail'
                  }
                  disabled
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  <span>{t.actionComment}</span>
                  {thread.length > 0 && (
                    <span className="entei-timeline-action-count">
                      {formatMetricCount(thread.length)}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="entei-timeline-action"
                  aria-pressed={detailLiked}
                  aria-label={actionLabel(
                    t.actionLike,
                    detailLikeCountLabel,
                  )}
                  disabled={likeBusy[selectedPost.id] ?? false}
                  onClick={() => toggleLike(selectedPost.id)}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>{t.actionLike}</span>
                  {detailLikeCountLabel !== '' && (
                    <span className="entei-timeline-action-count">
                      {detailLikeCountLabel}
                    </span>
                  )}
                </button>
                {/* Sharing has no link mechanism yet — inert until it does. */}
                <button
                  type="button"
                  className="entei-timeline-action"
                  disabled
                >
                  <Share2 size={14} aria-hidden="true" />
                  <span>{t.actionShare}</span>
                </button>
            </div>
          </article>

          {/* Reply composer: shadcn InputGroup with a block-end addon. The
              control comes first in the DOM so focus moves from the textarea
              into the footer actions (official InputGroupAddon contract).
              A closed post hides the composer entirely and shows the closed
              notice — existing comments stay listed read-only above. */}
          {selectedCommentsOpen ? (
            <form className="entei-timeline-reply" onSubmit={handleReply}>
              <HexAvatar
                className="entei-timeline-avatar"
                src={author?.avatar}
                alt={t.avatarAlt}
              />
              <div className="entei-timeline-input-group" data-slot="input-group">
                <textarea
                  className="entei-timeline-reply-input"
                  data-slot="input-group-control"
                  value={replyDraft}
                  onChange={(event) => setReplyDraft(draftFromChange(event))}
                  onCompositionEnd={(event) =>
                    setReplyDraft(clampTimelineDraft(event.currentTarget.value))
                  }
                  placeholder={t.replyPlaceholder}
                  aria-label={t.replyPlaceholder}
                  rows={1}
                />
                <div
                  className="entei-timeline-input-group-addon"
                  data-slot="input-group-addon"
                  data-align="block-end"
                >
                  <span
                    className="entei-timeline-input-group-text"
                    data-slot="input-group-text"
                    aria-hidden="true"
                  >
                    {utf8Length(replyDraft)}/{TIMELINE_POST_MAX_BYTES}
                  </span>
                  <button
                    type="submit"
                    className="entei-timeline-reply-submit"
                    data-slot="input-group-button"
                    aria-label={t.replySubmitAriaLabel}
                    disabled={!canReply}
                  >
                    <Send size={15} aria-hidden="true" />
                    <span>{t.replySubmit}</span>
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <p
              id="entei-timeline-comments-closed-detail"
              className="entei-timeline-comments-closed"
              role="status"
            >
              {t.commentsClosedNotice}
            </p>
          )}

          {threadFirstLoadPending ? (
            <TimelineThreadSkeleton statusLabel={t.loading} />
          ) : thread.length > 0 ? (
            <ul className="entei-timeline-comments" role="list">
              {thread.map((comment) => {
                // "Ours" is either the local store (this device's replies) or a
                // Freenet reply signed by this identity.
                const own =
                  author !== null &&
                  (localCommentIds.has(comment.id) ||
                    (author.authorId !== undefined &&
                      comment.authorId === author.authorId))
                    ? author
                    : null;
                const commentDisplay = postDisplay(
                  {
                    authorId:
                      comment.authorId ??
                      (own !== null ? author?.authorId : undefined),
                    authorName: comment.author.name,
                    authorHandle: comment.author.handle,
                  },
                  effectiveProfiles,
                );
                return (
                  <li className="entei-timeline-comment" key={comment.id}>
                    {/* Replies are written on this device (the network has
                        posts only), so a local reply follows the ACCOUNT
                        profile display (Freenet profile → signed handle); a
                        bundled seed reply keeps its own author. */}
                    <HexAvatar
                      className="entei-timeline-avatar"
                      src={
                        own !== null
                          ? own.avatar
                          : comment.authorId !== undefined
                            ? avatarFor({
                                authorId: comment.authorId,
                                avatar: comment.author.avatar,
                              })
                            : comment.author.avatar
                      }
                    />
                    <div className="entei-timeline-comment-main">
                      <span className="entei-timeline-author">
                        <span className="entei-timeline-author-name">
                          {commentDisplay.name}
                        </span>
                        <span className="entei-timeline-author-meta">
                          <span className="entei-timeline-author-handle">
                            {commentDisplay.handle}
                          </span>
                          {now !== null && (
                            <>
                              <span
                                className="entei-timeline-author-dot"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <time
                                className="entei-timeline-time"
                                dateTime={new Date(
                                  comment.createdAt,
                                ).toISOString()}
                              >
                                {formatRelativeTime(
                                  comment.createdAt,
                                  now,
                                  locale,
                                )}
                              </time>
                            </>
                          )}
                        </span>
                      </span>
                      <p className="entei-timeline-comment-body">
                        {comment.text}
                      </p>
                    </div>
                    {isContractOwner && (
                      <PostOptionsMenu
                        ariaLabel={t.commentOptionsAriaLabel}
                        deleteLabel={t.deleteAction}
                        onDelete={() => handleDeleteComment(comment)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="entei-timeline-comments-empty">{t.noComments}</p>
          )}
        </div>
      ) : (
        <>
          {/* Pull-to-refresh indicator: its height follows the finger, and it
              collapses to 0 when idle so it never reserves layout space. */}
          <div
            className="entei-timeline-pull"
            data-state={pullState}
            style={{ height: `${indicatorHeight}px` }}
            aria-live="polite"
            aria-hidden={pullState === 'idle'}
          >
            <RefreshCw
              className="entei-timeline-pull-icon"
              size={18}
              aria-hidden="true"
            />
            <span className="entei-timeline-pull-label">
              {isRefreshing ? t.refreshing : t.pullToRefresh}
            </span>
          </div>

          <form className="entei-timeline-composer" onSubmit={handlePublish}>
            <div className="entei-timeline-composer-row">
              <HexAvatar
                className="entei-timeline-avatar"
                src={author?.avatar}
                alt={t.avatarAlt}
              />
              <div
                className="entei-timeline-input-group"
                data-slot="input-group"
              >
                <textarea
                  ref={textareaRef}
                  className="entei-timeline-textarea"
                  data-slot="input-group-control"
                  value={draft}
                  onChange={(event) => setDraft(draftFromChange(event))}
                  onCompositionEnd={(event) =>
                    setDraft(clampTimelineDraft(event.currentTarget.value))
                  }
                  placeholder={t.composerPlaceholder}
                  aria-label={t.composerPlaceholder}
                  rows={1}
                />
                <div
                  className="entei-timeline-input-group-addon"
                  data-slot="input-group-addon"
                  data-align="block-end"
                >
                  <span
                    className="entei-timeline-input-group-text"
                    data-slot="input-group-text"
                    aria-hidden="true"
                  >
                    {utf8Length(draft)}/{TIMELINE_POST_MAX_BYTES}
                  </span>
                  {/* Comment opt-in: icon-only toggle next to the counter,
                      separated by a vertical rule. Default OFF, resets to OFF
                      after sending, and is never persisted. */}
                  <span
                    className="entei-timeline-comment-divider"
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    className="entei-timeline-comment-toggle"
                    aria-pressed={commentsOptIn}
                    aria-label={
                      commentsOptIn ? t.commentsOptInOn : t.commentsOptInOff
                    }
                    title={
                      commentsOptIn ? t.commentsOptInOn : t.commentsOptInOff
                    }
                    onClick={() => setCommentsOptIn((value) => !value)}
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                  </button>
                  <button
                    type="submit"
                    className="entei-timeline-publish"
                    data-slot="input-group-button"
                    aria-label={t.composerSubmitAriaLabel}
                    disabled={!canPublish}
                  >
                    <Send size={15} aria-hidden="true" />
                    <span>{t.composerSubmit}</span>
                  </button>
                </div>
              </div>
            </div>
          </form>

          {/* Desktop "new posts" pill: appears when the poll found posts that
              are not on screen yet. Clicking adopts them and scrolls to top. */}
          {pendingCount > 0 && (
            <div className="entei-timeline-new-posts-wrap" role="status">
              <button
                type="button"
                className="entei-timeline-new-posts"
                onClick={showNewPosts}
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>{formatNewPostsLabel(t.showNewPosts, pendingCount)}</span>
              </button>
            </div>
          )}

          {firstLoadPending ? (
            /* First load: the skeleton replaces the list AND the terminal
               "no more posts" label, so an empty store never flashes the end
               of the feed before the real rows arrive. */
            <TimelineFeedSkeleton statusLabel={t.loading} />
          ) : feed.length === 0 && (localLoadFailed || remoteLoadFailed) ? (
            /* A failed read (offline node, timeout, unreadable store) is not a
               true empty feed: show a retry state instead of "no posts". */
            <div className="entei-timeline-new-posts-wrap" role="status">
              <p className="entei-timeline-end">{t.loadFailed}</p>
              <button
                type="button"
                className="entei-timeline-new-posts"
                onClick={triggerRefresh}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>{t.retry}</span>
              </button>
            </div>
          ) : (
            <>
              <ul className="entei-timeline-feed" role="list">
            {visiblePosts.map((post) => {
              const { liked, count: likeCount } = postLikeState(post.id);
              // Resolved once per row: the current profile wins (our own local
              // profile first, then the fetched/cached one), the signed `handle`
              // is the fallback (docs §10.5).
              const authorDisplay = postDisplay(post, effectiveProfiles);
              // Computed once per post: the label feeds both the aria-label
              // and the badge below. Replies (local + Freenet `parent` posts)
              // share the detail thread's derivation so every device agrees.
              const commentCountLabel = formatMetricCount(
                replyCountByPost.get(post.id) ?? 0,
              );
              const likeCountLabel = formatMetricCount(likeCount);
              // Closed posts still open the read-only thread and keep their
              // existing comment count, with a hint that new comments are off.
              const commentsClosed = post.commentsEnabled === false;
              return (
                <li
                  className="entei-timeline-post"
                  key={post.id}
                  onClick={() => openPost(post.id)}
                >
                  {/* The whole card opens the thread. The avatar + content
                      wrapper keeps the keyboard affordance (role=button +
                      focus ring) because the content is flow content; the
                      pointer handler lives on the card so padding and the
                      action-row gutter are clickable too. Action pills stop
                      propagation so Like/Share never navigate.
                      Same two-column grid as the thread below (`post-open`),
                      so opening a post never shifts the avatar or the text. */}
                  <div
                    className="entei-timeline-post-open"
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      openPost(post.id);
                    }}
                  >
                    <HexAvatar className="entei-timeline-avatar" src={avatarFor(post)} />
                    <div className="entei-timeline-post-main">
                      <span className="entei-timeline-author">
                        <span className="entei-timeline-author-name">
                          {authorDisplay.name}
                        </span>
                        <span className="entei-timeline-author-meta">
                          <span className="entei-timeline-author-handle">
                            {authorDisplay.handle}
                          </span>
                          {now !== null && (
                            <>
                              <span
                                className="entei-timeline-author-dot"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <time
                                className="entei-timeline-time"
                                dateTime={new Date(post.createdAt).toISOString()}
                              >
                                {formatRelativeTime(post.createdAt, now, locale)}
                              </time>
                            </>
                          )}
                        </span>
                      </span>

                      <p className="entei-timeline-post-body">
                        {post.message}
                      </p>
                    </div>
                  </div>

                  {isContractOwner && (
                    <PostOptionsMenu
                      ariaLabel={t.postOptionsAriaLabel}
                      deleteLabel={t.deleteAction}
                      onDelete={() => handleDeletePost(post)}
                    />
                  )}

                  <div className="entei-timeline-post-actions">
                    <button
                      type="button"
                      className="entei-timeline-action"
                      aria-label={actionLabel(
                        t.actionComment,
                        commentCountLabel,
                      )}
                      title={commentsClosed ? t.commentsClosedNotice : undefined}
                      aria-description={
                        commentsClosed ? t.commentsClosedNotice : undefined
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        openPost(post.id);
                      }}
                    >
                      <MessageSquare size={14} aria-hidden="true" />
                      <span>{t.actionComment}</span>
                      {commentCountLabel !== '' && (
                        <span className="entei-timeline-action-count">
                          {commentCountLabel}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="entei-timeline-action"
                      aria-pressed={liked}
                      aria-label={actionLabel(t.actionLike, likeCountLabel)}
                      disabled={likeBusy[post.id] ?? false}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleLike(post.id);
                      }}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      <span>{t.actionLike}</span>
                      {likeCountLabel !== '' && (
                        <span className="entei-timeline-action-count">
                          {likeCountLabel}
                        </span>
                      )}
                    </button>
                    {/* Sharing has no link mechanism yet — inert until it does. */}
                    <button
                      type="button"
                      className="entei-timeline-action"
                      disabled
                    >
                      <Share2 size={14} aria-hidden="true" />
                      <span>{t.actionShare}</span>
                    </button>
                  </div>
                </li>
              );
            })}
              </ul>

              {/* Infinite scroll: the sentinel is not a post, so it stays outside
                  the list (keeps `listitem` counts equal to the rendered posts). */}
              {hasMore ? (
                <div
                  className="entei-timeline-sentinel"
                  ref={sentinelRef}
                  aria-hidden="true"
                />
              ) : (
                <p className="entei-timeline-end">{t.endOfFeed}</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
