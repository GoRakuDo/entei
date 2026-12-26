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
  MessageSquare,
  RefreshCw,
  Send,
  Share2,
  Sparkles,
} from 'lucide-react';
import { HexAvatar } from '@/components/ui/hex-avatar';

import { getDictionary } from '@i18n/index';
import {
  LOCALE_CHANGE_EVENT,
  type LocaleChangeDetail,
} from '@i18n/locale-events';
import type { Locale } from '@i18n/types';
import {
  PROFILE_CHANGED_EVENT,
  deriveAutoProfileUsername,
  isPlaceholderProfileName,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { adoptSavedDiscordAvatarOnce } from '@/features/player/profile/discord-avatar-migration';
import { reclaimProfileHandleOnce } from '@/features/player/profile/handle-reclaim';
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
  formatMetricCount,
  formatRelativeTime,
  loadTimelineState,
  mergePostsById,
  mergeTimelinePosts,
  readCanonicalIdMap,
  readTimelineState,
  rememberCanonicalId,
  rememberLocalAuthorId,
  timelineSeedsEnabled,
  upsertLocalTimelineComment,
  writeLikedIdsDb,
  writeTimelineState,
  TIMELINE_STORAGE_KEY,
  type TimelineComment,
  type TimelinePost,
} from '@/features/timeline/timeline-store';
import {
  FreenetTimelineClient,
  createLocalStoragePendingStore,
  canonicalLegacyLikeIds,
  derivePostLikeState,
  enqueuePendingFreenetLike,
  enqueuePendingFreenetPost,
  flushPendingTimelineLikes,
  freenetPostToTimelinePost,
  isCanonicalPostIdHex,
  mergeFeedPosts,
  mergeLikeSets,
  mergeRemotePosts,
  mergeThreadComments,
  migrateLegacyLikeSet,
  pruneMigratedLikedIds,
  publishTimelineLike,
  publishTimelineReply,
  removePendingFreenetLike,
  repliesByParent,
  resolveWinningLikeSets,
  utf8Length,
  type FreenetLikeSet,
  type FreenetPost,
} from '@/features/timeline/freenet-timeline';
import {
  FREENET_LEGACY_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateLegacyContractsToCurrent,
  migrateLocalPostsToContract,
} from '@/features/timeline/freenet-migration';
import { resolveTimelineTargets } from '@/features/timeline/freenet-directory';
import { applyFreenetPublishOutcome } from '@/features/timeline/freenet-transport-status';
import {
  fetchFreenetIdentityStatus,
  signFreenetLikeSet,
  signFreenetPost,
} from '@/features/timeline/freenet-identity';
import {
  ONBOARDING_PATH,
  resolveOnboardingRedirect,
} from '@/features/onboarding/first-run';
import {
  postDisplay,
  type ProfileDisplay,
} from '@/features/timeline/freenet-profile';
import { resolvePostAvatar } from '@/features/timeline/freenet-avatar';
import {
  hydrateLocalProfileFromFreenet,
  loadFeedProfileAvatars,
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
  FreenetPresenceClient,
  filterDormantAuthors,
  publishOwnPresenceOnStartup,
} from '@/features/timeline/freenet-presence';
import {
  recordTimelineReactionDb,
  recordTimelineViewDb,
  recordWireIdMapDb,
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
  const [author, setAuthor] = useState<LocalAuthor | null>(null);
  const [localPosts, setLocalPosts] = useState<TimelinePost[]>([]);
  const [likedIds, setLikedIds] = useState<string[]>([]);
  const [comments, setComments] = useState<TimelineComment[]>([]);
  // v3 LikeSets from the contract (LWW winners per author), plus the local
  // legacy/fallback liked ids above (seeds, unpublished local posts, offline).
  const [likeSets, setLikeSets] = useState<FreenetLikeSet[]>([]);
  const likeSetsRef = useRef<FreenetLikeSet[]>([]);
  // The own person box's likes (reflection-only view, NOT a v3 LikeSet: it
  // carries no per-set signature and lives in a different version space).
  const [bundleLikes, setBundleLikes] = useState<BundleLikesView | null>(null);
  const bundleLikesRef = useRef<BundleLikesView | null>(null);
  const likedIdsRef = useRef<string[]>([]);
  // Optimistic press state per feed post id until the LikeSet publish settles.
  const [likeOverride, setLikeOverride] = useState<Record<string, boolean>>({});
  // Latest desired press state per post (synchronous, survives re-render lag).
  const likeDesiredRef = useRef<Record<string, boolean>>({});
  // Posts whose LikeSet publish is in flight (re-click is ignored while busy).
  const likeBusyRef = useRef<Set<string>>(new Set());
  const [likeBusy, setLikeBusy] = useState<Record<string, boolean>>({});
  // Serializes like-set publishes/migration so `version` stays monotonic.
  const likeQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Local post id → canonical Freenet post id (v3 replies/likes address the
  // canonical id, while local rows keep their SQLite/local id).
  const [canonicalIds, setCanonicalIds] = useState<Record<string, string>>(
    () => readCanonicalIdMap(),
  );
  const canonicalIdsRef = useRef<Record<string, string>>(canonicalIds);
  // Presence client (created once, Tauri only) and the lastActiveAt map
  // resolved for remote reply authors (docs §2). Unknown authors are absent =
  // Active, so the decay filter never hides un-fetchable comments.
  const presenceRef = useRef<FreenetPresenceClient | null>(null);
  const presenceRequestedRef = useRef<Set<string>>(new Set());
  const [presenceLastActive, setPresenceLastActive] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  // Reaction observations already recorded this session, so a re-render does
  // not re-send the same local activity record repeatedly.
  const recordedReactionRef = useRef<Set<string>>(new Set());
  const [freenetOnline, setFreenetOnline] = useState(false);
  const legacyLikeMigratingRef = useRef(false);
  const pendingLikeFlushingRef = useRef(false);
  const pendingLikeFlushRetryRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [pendingLikeFlushTick, setPendingLikeFlushTick] = useState(0);
  // Current identity id, readable after awaits (identity switch mid-flush).
  const authorIdRef = useRef<string | undefined>(author?.authorId);
  // Post detail view: `null` is the feed, an id is that post's thread.
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [draft, setDraft] = useState('');
  // Per-post comment opt-in while composing (docs FREENET_ACTIVITY_AND_DECAY
  // §3.1). Default OFF and never persisted: every post starts closed. The
  // toggle resets to OFF after the post is sent.
  const [commentsOptIn, setCommentsOptIn] = useState(false);
  const [now, setNow] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_POSTS);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  // Posts that arrived over Freenet. Memory only: the network is the store, so
  // they are re-fetched on every mount instead of being persisted locally.
  const [remotePosts, setRemotePosts] = useState<TimelinePost[]>([]);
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Freenet session for this mount. `null` until the first connect resolves,
  // and left null when no local node answers (the feed stays local).
  const freenetRef = useRef<FreenetTimelineClient | null>(null);
  // One migration attempt per mount; the persisted marker makes a second
  // launch a no-op for the posts already carried over.
  const migrationStartedRef = useRef(false);
  const rootRef = useRef<HTMLElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // Posts the reader has not accepted yet. The snapshot is the parked payload;
  // `showNewPosts` re-reads the store and merges by id on top of it, so a write
  // made while the pill was waiting is never dropped.
  const pendingSnapshotRef = useRef<TimelinePost[] | null>(null);
  const pendingLikesRef = useRef<string[]>([]);
  const localPostsRef = useRef<TimelinePost[]>([]);
  // Touch tracking lives in refs: the native listeners must see the current
  // values without being re-bound on every pointer move.
  const pullStartYRef = useRef<number | null>(null);
  const pullDistanceRef = useRef(0);
  const refreshingRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Boot cover release signal: sent once after identity + first feed paint. */
  const appReadySentRef = useRef(false);

  /** Re-sync the feed from storage and reset the clock behind the time labels. */
  const syncFromStorage = useCallback(async () => {
    // Desktop reads SQLite (user posts/replies + kv likedIds); browser reads
    // localStorage. Both return the same TimelineState shape, seeds excluded.
    const state = await loadTimelineState();
    setLocalPosts(state.posts);
    setLikedIds(state.likedIds);
    setComments(state.comments);
    setNow(Date.now());
    setVisibleCount(INITIAL_VISIBLE_POSTS);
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
    // One-time startup repair: a contract rebuild rotates the handle instance
    // id, which leaves the profile's own claim behind in the OLD instance. The
    // helper claims the saved handle again for the unlocked identity, never
    // touches a handle another identity still holds, and runs at most once per
    // session (no toast: everything it learns is traced).
    void reclaimProfileHandleOnce();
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
      }
    })();
    void (async () => {
      // The identity id is resolved here (one IPC round trip) rather than in the
      // synchronous read above: it is only needed when publishing, and until it
      // arrives the author is already complete for composing and rendering.
      void (async () => {
        const status = await fetchFreenetIdentityStatus();
        if (cancelled) return;
        const authorId = status?.authorId ?? undefined;
        if (authorId === undefined) return;
        setAuthor((current) => (current === null ? current : { ...current, authorId }));
      })();
      await syncFromStorage();
      const state = await loadTimelineState();
      if (cancelled) return;
      // Restore the view the CURRENT history entry describes. On a plain Home
      // load the entry is the feed (no marker); a remount on a thread entry (a
      // ClientRouter return, a reload) must show that thread instead of
      // silently dropping to the feed while the entry still says "thread".
      // The marker only counts when the post still exists in the store — one
      // another tab removed falls back to the feed. Remote (Freenet) posts are
      // not consulted: they arrive after this read, and a thread entry is only
      // ever written for a post that was on screen when it was opened.
      const marker = readTimelinePostMarker();
      if (
        marker !== null &&
        mergeTimelinePosts(state.posts).some((post) => post.id === marker)
      ) {
        setSelectedPostId(marker);
      }
      trace('home', 'feed_ready', {
        posts: state.posts.length,
        likes: state.likedIds.length,
        comments: state.comments.length,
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
  }, [localPosts]);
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
    if (isCanonicalPostIdHex(postId)) return postId;
    return canonicalIdsRef.current[postId] ?? null;
  }, []);

  /**
   * This identity's current liked canonical post ids, for the person box
   * publish: the own v3 LikeSet when known, else the canonicalized legacy ids.
   */
  const ownLikedPostIds = useCallback((): string[] => {
    const selfAuthorId = author?.authorId ?? null;
    if (selfAuthorId !== null) {
      const ownSet = resolveWinningLikeSets(likeSetsRef.current).find(
        (item) => item.author === selfAuthorId,
      );
      if (ownSet !== undefined) return ownSet.liked_post_ids;
    }
    const bundle = bundleLikesRef.current;
    if (bundle !== null) return bundle.liked_post_ids;
    return canonicalLegacyLikeIds(likedIdsRef.current, canonicalIdsRef.current);
  }, [author?.authorId]);

  // Keep the person-bundle runtime supplied with this identity's current own
  // liked ids (own winning LikeSet wins over the legacy store), so a profile
  // save never publishes an empty/stale like list into the box. Never note
  // an EMPTY list before a real source is loaded: the mount-render moment
  // (likes/likeSets still empty) must not erase the box's likes.
  useEffect(() => {
    const selfAuthorId = author?.authorId;
    if (!selfAuthorId) return;
    const ownSet = resolveWinningLikeSets(likeSets).find(
      (item) => item.author === selfAuthorId,
    );
    if (ownSet !== undefined) {
      noteOwnLikedPostIds(ownSet.liked_post_ids);
      return;
    }
    if (bundleLikes !== null) {
      noteOwnLikedPostIds(bundleLikes.liked_post_ids);
      return;
    }
    if (likedIds.length > 0) {
      noteOwnLikedPostIds(canonicalLegacyLikeIds(likedIds, canonicalIds));
    }
  }, [likeSets, likedIds, canonicalIds, bundleLikes, author?.authorId]);

  /** Remember a local-row id → canonical post id mapping (state + storage). */
  const rememberCanonical = useCallback(
    (localId: string, canonicalId: string) => {
      if (
        localId === canonicalId ||
        !isCanonicalPostIdHex(canonicalId) ||
        canonicalIdsRef.current[localId] === canonicalId
      ) {
        return;
      }
      const next = { ...canonicalIdsRef.current, [localId]: canonicalId };
      canonicalIdsRef.current = next;
      setCanonicalIds(next);
      rememberCanonicalId(localId, canonicalId);
      // Mirror the learned pairing into the local DB wire-id map (fail-soft).
      void recordWireIdMapDb(localId, canonicalId, authorIdRef.current ?? null);
    },
    [],
  );

  /** Fold incoming LikeSets into the known list with the contract LWW winner. */
  const adoptLikeSets = useCallback((incoming: readonly FreenetLikeSet[]) => {
    if (incoming.length === 0) return;
    const next = mergeLikeSets(likeSetsRef.current, incoming);
    likeSetsRef.current = next;
    setLikeSets(next);
  }, []);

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

  /** Fold remote wire posts + LikeSets into the rendered feed (deduped, newest first). */
  const adoptRemotePosts = useCallback(
    (incoming: readonly FreenetPost[], incomingLikes: readonly FreenetLikeSet[] = []) => {
      if (incomingLikes.length > 0) adoptLikeSets(incomingLikes);
      if (incoming.length === 0) return;
      const mapped = incoming.map(freenetPostToTimelinePost);
      setRemotePosts((current) => mergeRemotePosts(current, mapped));
      const authorIds = incoming.map((post) => post.author);
      // Profiles FIRST, then avatars: a version rise replaces the cached picture
      // inside the profile read, so the avatar read has to follow it to see the
      // new bytes (review MED 2).
      void resolveProfiles(authorIds).then(() => resolveAvatars(authorIds));
    },
    [adoptLikeSets, resolveProfiles, resolveAvatars],
  );

  // A different identity must never inherit the previous one's box likes.
  useEffect(() => {
    setBundleLikes(null);
  }, [author?.authorId]);

  // Person box (docs §10.16): on Home mount / identity arrival, GET the own
  // box and reflect it into the feed — likes as a reflection-only view, posts
  // as remote posts (the profile part is applied inside `syncOwnPersonBundle`).
  useEffect(() => {
    const authorId = author?.authorId;
    if (!authorId) return;
    let cancelled = false;
    void syncOwnPersonBundle(authorId)
      .then((applied) => {
        // Identity switched (A → B) while A's GET was in flight: the previous
        // identity's box must not land in the new identity's feed.
        if (cancelled) return;
        // A stale box is skipped wholesale (likes are null, posts empty).
        if (applied === null || applied.stale || applied.likes === null) return;
        setBundleLikes(applied.likes);
        if (applied.posts.length > 0) adoptRemotePosts(applied.posts);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [author?.authorId, adoptRemotePosts]);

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
    const startLocalPostMigration = () => {
      if (migrationStartedRef.current) return;
      migrationStartedRef.current = true;
      void (async () => {
        // Resolve the directory (案内板) targets once and hand the SAME
        // contract id / retired list to both migration steps, so a directory
        // rotation moves local posts and retired shards to the current
        // destination instead of the pinned constant.
        const targets = await resolveTimelineTargets();
        const contractId = targets.defaultContractId;
        await migrateLocalPostsToContract({
          contractId,
          readLocalPosts: async () => (await loadTimelineState()).posts,
          // Local replies are re-signed too when their parent's canonical id is
          // known (parent-signed v3 reply); unresolved parents stay for later.
          readLocalReplies: async () => (await loadTimelineState()).comments,
          canonicalIds: { ...canonicalIdsRef.current },
          fetchStatus: fetchFreenetIdentityStatus,
          signPost: signFreenetPost,
          publishPost: (signed) =>
            freenetRef.current?.publishPost(signed) ?? Promise.resolve(false),
          markerStore: createLocalStorageMigrationStore(),
        }).then((result) => {
          trace('home', 'freenet_migrate_local_posts', { ...result });
          const live = freenetRef.current;
          if (live === null) return undefined;
          return migrateLegacyContractsToCurrent({
            contractId,
            legacyContractIds: targets.retiredContractIds,
            readContractBytes: (id) => live.getContractStateBytes(id),
            readExistingState: async () => {
              const current = await live.loadFullStateDetailed();
              if (current.kind === 'ok' || current.kind === 'empty') {
                return {
                  posts: current.state.posts,
                  likes: current.state.likes,
                };
              }
              // `invalid` / `error`: unreadable is NOT empty — migration aborts
              // without marking and retries on the next launch.
              return null;
            },
            publishPost: (post) => live.publishPostNow(post),
            publishLikeSet: (likeSet) => live.publishLikeSet(likeSet),
            fetchStatus: fetchFreenetIdentityStatus,
            signPost: signFreenetPost,
            markerStore: createLocalStorageMigrationStore(
              undefined,
              FREENET_LEGACY_MIGRATION_KEY,
            ),
          }).then((legacy) => {
            trace('home', 'freenet_migrate_legacy_done', { ...legacy });
          });
        });
      })();
    };
    const client = new FreenetTimelineClient({
      onStatus: (status) => {
        trace(
          'home',
          status === 'online' ? 'freenet_ready' : 'freenet_offline',
          {},
        );
        setFreenetOnline(status === 'online');
        if (status === 'online') startLocalPostMigration();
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
    void client.subscribe(adoptRemotePosts);
    return () => {
      freenetRef.current = null;
      client.disconnect();
    };
  }, [adoptRemotePosts]);

  // Presence (docs FREENET_ACTIVITY_AND_DECAY §2.2): create the client once on
  // startup and declare this device Active (one signed record, fail-soft).
  useEffect(() => {
    if (!isTauri()) return;
    const client = new FreenetPresenceClient();
    presenceRef.current = client;
    void publishOwnPresenceOnStartup(client).catch(() => undefined);
    return () => {
      if (presenceRef.current === client) presenceRef.current = null;
      client.disconnect();
    };
  }, []);

  // A startup publish attempted while the local node was still booting fails
  // (fail-soft, not latched). Re-attempt when the timeline session transitions
  // online so presence is declared once the node can actually accept it.
  useEffect(() => {
    if (!freenetOnline || !isTauri()) return;
    const client = presenceRef.current;
    if (client === null) return;
    void publishOwnPresenceOnStartup(client).catch(() => undefined);
  }, [freenetOnline]);

  const t = getDictionary(locale).timeline;
  // Replies are thread entries, not top-level feed posts: `parent`-carrying
  // wire posts are excluded from the feed and shown under their parent.
  const remoteTopLevel = useMemo(
    () => remotePosts.filter((post) => post.parentId === undefined),
    [remotePosts],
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
      const local =
        selfAuthorId === null
          ? localPosts
          : localPosts.map((post) =>
              post.authorId === undefined
                ? { ...post, authorId: selfAuthorId }
                : post,
            );
      return mergeFeedPosts(local, remoteTopLevel, { selfAuthorId });
    },
    [localPosts, remoteTopLevel, author?.authorId],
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
    () => repliesByParent(remotePosts),
    [remotePosts],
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
      return [...merged, ...seeds].sort((a, b) => a.createdAt - b.createdAt);
    },
    [
      canonicalIdFor,
      remoteRepliesByParent,
      localCommentsByPost,
      seedCommentsByPost,
      author?.authorId,
      presenceLastActive,
      now,
    ],
  );
  // Fetch presence for remote reply authors we have not asked about yet; only
  // fetched records enter the map (a failed GET leaves the author Active).
  useEffect(() => {
    if (!isTauri()) return;
    const client = presenceRef.current;
    if (client === null) return;
    const selfAuthorId = author?.authorId ?? null;
    const batch: string[] = [];
    for (const replies of remoteRepliesByParent.values()) {
      for (const reply of replies) {
        const authorId = reply.authorId;
        if (
          typeof authorId !== 'string' ||
          authorId.length === 0 ||
          authorId === selfAuthorId ||
          presenceRequestedRef.current.has(authorId)
        ) {
          continue;
        }
        presenceRequestedRef.current.add(authorId);
        batch.push(authorId);
      }
    }
    if (batch.length === 0) return;
    void client
      .loadLastActive(batch)
      .then((map) => {
        // Authors that could not be fetched stay Active; release them from the
        // requested set so a later pass can retry them.
        for (const authorId of batch) {
          if (!map.has(authorId)) {
            presenceRequestedRef.current.delete(authorId);
            client.forgetVisited(authorId);
          }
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
  }, [remoteRepliesByParent, author?.authorId]);
  const thread = useMemo(
    () => (selectedPost === null ? [] : threadCommentsFor(selectedPost)),
    [selectedPost, threadCommentsFor],
  );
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
  // Winning LikeSet per author (v3 LWW), derived once per render.
  const winningLikeSets = useMemo(
    () => resolveWinningLikeSets(likeSets),
    [likeSets],
  );
  /**
   * Derived like state for a post: one per winning LikeSet containing the
   * post's canonical id (never double-counted), plus the dev seed baseline and
   * any local-only fallback press. The v3 LikeSet is the source of truth; the
   * person box likes view is only used when no own LikeSet exists yet.
   */
  const derivedLikeState = useCallback(
    (postId: string): { liked: boolean; count: number } =>
      derivePostLikeState({
        postId,
        canonicalId: canonicalIdFor(postId),
        winningLikeSets,
        selfAuthorId: author?.authorId ?? null,
        bundleLikedPostIds: bundleLikes?.liked_post_ids ?? null,
        legacyLikedIds: likedIds,
        seedBaseline: timelineSeedsEnabled()
          ? (TIMELINE_SEED_LIKE_COUNTS[postId] ?? 0)
          : 0,
      }),
    [canonicalIdFor, winningLikeSets, likedIds, bundleLikes, author?.authorId],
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
  // The thread header's author block, resolved once per render (the same rule
  // as a feed row: the fetched profile wins, the signed `handle` is the
  // fallback).
  const selectedPostDisplay =
    selectedPost === null ? null : postDisplay(selectedPost, profiles);
  const canReply = clampTimelineComment(replyDraft).length > 0;
  const isDetail = selectedPost !== null;
  // Per-post comment opt-in (docs §3): a post without `commentsEnabled: true`
  // (old posts, wire omissions, local defaults) is closed for new replies.
  const selectedCommentsOpen = selectedPost?.commentsEnabled === true;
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
  const checkForNewPosts = useCallback(() => {
    if (typeof window === 'undefined') return;
    const isDesktop =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches
        : true;
    if (!isDesktop) return;

    const state = readTimelineState();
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
    const timer = setInterval(checkForNewPosts, NEW_POSTS_POLL_INTERVAL_MS);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== TIMELINE_STORAGE_KEY) return;
      checkForNewPosts();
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

    const state = readTimelineState();
    const parked = state.posts.length > 0 ? state.posts : snapshot;
    const likes = state.likedIds.length > 0 ? state.likedIds : snapshotLikes;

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
  }, [pendingCount]);

  const triggerRefresh = useCallback(() => {
    refreshingRef.current = true;
    setIsRefreshing(true);
    void syncFromStorage();
    // A pull is also the reader saying "try the network again": a disconnected
    // Freenet client retries IMMEDIATELY (the backoff is reset) instead of
    // waiting out its timer, and a connected one re-GETs the contract. Both
    // resolve quietly — the feed never waits on them.
    const client = freenetRef.current;
    if (client !== null) {
      void client.refresh().then((connected) => {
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
  // feed renders.
  }, [hasMore, visibleCount, onboardingGate]);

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
        const status = await fetchFreenetIdentityStatus();
        if (status === null || !status.unlocked) {
          trace('home', 'freenet_publish_no_identity', { postId: post.id });
          return;
        }
        const signed = await signFreenetPost({
          created_at: post.createdAt,
          handle: post.authorHandle,
          message: post.message,
          parent: null,
          commentsEnabled: post.commentsEnabled === true,
          ...(status.authorId !== null
            ? { expectedAuthorId: status.authorId }
            : {}),
        });
        if (signed === null) {
          trace('home', 'freenet_sign_failed', { postId: post.id });
          return;
        }
        // Remember the canonical wire id so v3 replies/likes on this local row
        // address the post the network knows.
        rememberCanonical(post.id, signed.id);
        // The person box's posts[] is built from the wire posts we signed.
        recordOwnSignedPost(signed);
        // Tag the local row with the signing identity so its network echo is
        // recognised as the same post instead of appearing a second time.
        setLocalPosts((current) =>
          current.map((item) =>
            item.id === post.id ? { ...item, authorId: signed.author } : item,
          ),
        );
        // Persist the identity tag for the DB row read-back too (the SQLite
        // row has no author_id column).
        rememberLocalAuthorId(post.id, signed.author);
        // Read the client at publish time (not at click time): a session may
        // have been rebuilt while signing. Without one, queue the signed post
        // so the next live session flushes it.
        const client = freenetRef.current;
        if (client === null) {
          const queued = enqueuePendingFreenetPost(signed);
          trace('home', 'freenet_publish', {
            postId: post.id,
            published: false,
            queued,
          });
          return;
        }
        const published = await client.publishPost(signed);
        trace('home', 'freenet_publish', { postId: post.id, published });
        if (published) {
          // Mirror the whole person box after a successful post publish.
          void publishOwnPersonBundle({ likedPostIds: ownLikedPostIds() });
        }
      })();
    },
    [rememberCanonical, ownLikedPostIds],
  );

  /**
   * Best-effort v3 reply publish: signs with `parent = parent's canonical id`
   * (Rust `freenet_timeline_sign_post`), publishes to the timeline contract and
   * tags the local reply with its wire id so the network echo dedupes. A reply
   * with no canonical parent yet stays local-only.
   */
  const publishReplyToFreenet = useCallback(
    (
      comment: TimelineComment,
      parentCanonicalId: string | null,
      handle: string,
    ) => {
      if (parentCanonicalId === null) {
        trace('home', 'freenet_reply_local_only', { commentId: comment.id });
        return;
      }
      void (async () => {
        const result = await publishTimelineReply(
          {
            parentCanonicalId,
            message: comment.text,
            handle,
            createdAt: comment.createdAt,
          },
          {
            // Read the client at publish time; with none, the signed reply goes
            // to the durable pending queue instead of being dropped.
            client: freenetRef.current,
            fetchStatus: fetchFreenetIdentityStatus,
            signPost: signFreenetPost,
            queuePost: (post) => enqueuePendingFreenetPost(post),
          },
        );
        // Only stamp the wire id once the reply was actually stored/queued by
        // a live publish. A queued reply gets its wire id back through the
        // network echo (`mergeThreadComments` dedupes it against this local row).
        if (result.published && result.signed !== null) {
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
          // Keep the identity tag for the DB row read-back too.
          rememberLocalAuthorId(comment.id, signed.author);
          recordOwnSignedPost(signed);
          void publishOwnPersonBundle({ likedPostIds: ownLikedPostIds() });
        }
        trace('home', 'freenet_reply_publish', {
          commentId: comment.id,
          wireId: result.published ? (result.signed?.id ?? null) : null,
          published: result.published,
          queued: result.queued ?? false,
          reason: result.reason ?? null,
        });
      })();
    },
    [ownLikedPostIds],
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
          const created = await createPostDb(draft, postAuthor);
          if (created === null) return;
          // Carried in-memory onto the row and into the signature: the SQLite
          // post table has no comments_enabled column, so the local row holds
          // the flag while this session lives and the wire post carries it.
          const post: TimelinePost =
            commentsOptIn === true ? { ...created, commentsEnabled: true } : created;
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
            commentsEnabled: post.commentsEnabled === true,
            totalPosts: localPostsRef.current.length + 1,
          });
          publishToFreenet(post);
        })();
        return;
      }
      const created = createTimelinePost(draft, postAuthor);
      if (created === null) return;
      const post: TimelinePost =
        commentsOptIn === true ? { ...created, commentsEnabled: true } : created;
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
        commentsEnabled: post.commentsEnabled === true,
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
      if (isTauri()) {
        const base = likedIdsRef.current;
        const next = nextLiked
          ? base.includes(postId)
            ? base
            : [...base, postId]
          : base.filter((id) => id !== postId);
        const saved = await writeLikedIdsDb(next);
        if (!saved) return;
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
      // A like is a full-state write, so replies written in another tab have to
      // be merged in as well or they would be clobbered by the React copy.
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
    },
    [comments, localPosts, persist],
  );

  /** Replace the local liked-id fallback list and persist it on both runtimes. */
  const applyLikedIds = useCallback(
    (next: string[]) => {
      likedIdsRef.current = next;
      setLikedIds(next);
      if (isTauri()) {
        void writeLikedIdsDb(next);
        return;
      }
      const state = readTimelineState();
      persist(state.posts, next, state.comments);
    },
    [persist],
  );

  const clearLikeOverride = useCallback((postId: string) => {
    delete likeDesiredRef.current[postId];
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
      // A click while the same post's LikeSet publish is in flight is ignored
      // (the button is disabled too); this keeps the desired state unambiguous.
      if (likeBusyRef.current.has(postId)) return;
      const canonicalId = canonicalIdFor(postId);
      const selfAuthorId = author?.authorId ?? null;
      const targetAuthorId =
        feed.find((post) => post.id === postId)?.authorId ?? null;
      if (
        canonicalId !== null &&
        selfAuthorId !== null &&
        freenetRef.current !== null
      ) {
        // v3 path: optimistic DESIRED press (add or clear), then sign+publish.
        const derived = derivedLikeState(postId);
        const displayed =
          likeDesiredRef.current[postId] ?? likeOverride[postId] ?? derived.liked;
        const nextLiked = !displayed;
        if (nextLiked) {
          recordReactionOnce(
            canonicalId,
            'like',
            'given',
            targetAuthorId,
            Date.now(),
          );
        }
        likeDesiredRef.current[postId] = nextLiked;
        setLikeOverride((current) => ({ ...current, [postId]: nextLiked }));
        markLikeBusy(postId, true);
        const run = likeQueueRef.current
          .then(async () => {
            const client = freenetRef.current;
            const liked = likeDesiredRef.current[postId] ?? nextLiked;
            // Snapshot the legacy ids and the canonical-id map together so the
            // fold and the prune below operate on EXACTLY the same set: an echo
            // effect adding a mapping during the await must not make prune drop
            // an id that was never folded.
            const legacySnapshot = [...likedIdsRef.current];
            const canonicalSnapshot = { ...canonicalIdsRef.current };
            const result =
              client === null
                ? { likeSet: null, published: false, reason: 'offline' }
                : await publishTimelineLike(
                    {
                      postId: canonicalId,
                      liked,
                      // Fold any not-yet-migrated legacy ids into the base using
                      // the same canonicalization map as pruning.
                      legacyIds: canonicalLegacyLikeIds(
                        legacySnapshot,
                        canonicalSnapshot,
                      ),
                      likeSets: likeSetsRef.current,
                      now: Date.now(),
                    },
                    {
                      client,
                      readLikeSets: () => client.fetchLikeSets(),
                      fetchStatus: fetchFreenetIdentityStatus,
                      signLikeSet: signFreenetLikeSet,
                    },
                  );
            if (result.published) {
              removePendingFreenetLike(canonicalId, selfAuthorId);
              if (result.likeSet !== null) adoptLikeSets([result.likeSet]);
              clearLikeOverride(postId);
              // Remove only the legacy entries that were actually folded (the
              // prune uses the SAME snapshot as the fold). New ids added while
              // the publish was in flight are left untouched.
              const remainingLegacy = pruneMigratedLikedIds(
                legacySnapshot,
                canonicalSnapshot,
              );
              const kept = new Set(remainingLegacy);
              const removed = new Set(
                legacySnapshot.filter((id) => !kept.has(id)),
              );
              if (removed.size > 0) {
                const next = likedIdsRef.current.filter(
                  (id) => !removed.has(id),
                );
                if (next.length !== likedIdsRef.current.length) {
                  applyLikedIds(next);
                }
              }
              trace('home', 'freenet_like_publish', {
                postId,
                liked,
                version: result.likeSet?.version ?? null,
              });
              // Mirror the whole person box after a successful like publish.
              void publishOwnPersonBundle({
                likedPostIds: result.likeSet?.liked_post_ids ?? ownLikedPostIds(),
              });
            } else {
              // Could not publish (locked identity, offline, state read failed,
              // rejected): keep the press in the local fallback store AND in
              // the durable desired-state queue so a reconnect flushes it.
              trace('home', 'freenet_like_publish_failed', {
                postId,
                reason: result.reason ?? 'unknown',
              });
              enqueuePendingFreenetLike({
                postId: canonicalId,
                liked,
                queuedAt: Date.now(),
                authorId: selfAuthorId,
              });
              clearLikeOverride(postId);
              await toggleFallbackLike(postId, liked);
            }
          })
          .catch(async (error: unknown) => {
            // Keep the queue usable after an unexpected failure and restore the UI.
            trace('home', 'freenet_like_publish_failed', {
              postId,
              reason: error instanceof Error ? error.message : String(error),
            });
            enqueuePendingFreenetLike({
              postId: canonicalId,
              liked: nextLiked,
              queuedAt: Date.now(),
              authorId: selfAuthorId,
            });
            clearLikeOverride(postId);
            await toggleFallbackLike(postId, nextLiked);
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
      // A like on a canonical post that cannot go through the v3 path now
      // (no client / offline) still enters the durable desired-state queue,
      // scoped to the pressing identity.
      if (canonicalId !== null && selfAuthorId !== null) {
        enqueuePendingFreenetLike({
          postId: canonicalId,
          liked: nextLiked,
          queuedAt: Date.now(),
          authorId: selfAuthorId,
        });
      }
      void toggleFallbackLike(postId, nextLiked);
    },
    [
      author?.authorId,
      canonicalIdFor,
      clearLikeOverride,
      derivedLikeState,
      adoptLikeSets,
      applyLikedIds,
      feed,
      likeOverride,
      markLikeBusy,
      ownLikedPostIds,
      recordReactionOnce,
      toggleFallbackLike,
    ],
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
      // Comments are per-post opt-in (docs §3): a closed post must not accept a
      // reply through any path, not just the hidden form.
      if (selectedPost.commentsEnabled !== true) return;
      const replyAuthor = storableAuthor(author);
      const parentCanonicalId = canonicalIdFor(selectedPostId);
      if (isTauri()) {
        void (async () => {
          let comment: TimelineComment | null = null;
          if (isCanonicalPostIdHex(selectedPostId)) {
            // Remote parent: there is no local `timeline_posts` row to hang a
            // parent_id FK on, so the reply lives in the local-storage comments
            // (merged into the state on every load) instead of failing the FK.
            comment = createTimelineComment(selectedPostId, replyDraft, replyAuthor);
            if (comment !== null) upsertLocalTimelineComment(comment);
          } else {
            comment = await createReplyDb(selectedPostId, replyDraft, replyAuthor);
            if (comment === null) {
              // Fallback when the parent row is not in SQLite (e.g. missing):
              // keep the reply locally rather than dropping it.
              comment = createTimelineComment(selectedPostId, replyDraft, replyAuthor);
              if (comment !== null) upsertLocalTimelineComment(comment);
            }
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
          publishReplyToFreenet(comment, parentCanonicalId, replyAuthor.handle);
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
      publishReplyToFreenet(comment, parentCanonicalId, replyAuthor.handle);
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
    for (const set of winningLikeSets) {
      if (set.author === selfAuthorId) continue;
      for (const likedId of set.liked_post_ids) {
        if (!feedCanonicalIds.has(likedId)) continue;
        recordReactionOnce(likedId, 'like', 'received', set.author, set.updated_at);
      }
    }
  }, [winningLikeSets, feed, canonicalIdFor, author?.authorId, recordReactionOnce]);

  // Learn local-row → canonical-id mappings from the network echo of our own
  // posts (covers posts migrated or published in an earlier session).
  useEffect(() => {
    const selfAuthorId = author?.authorId;
    if (selfAuthorId === undefined) return;
    for (const remote of remoteTopLevel) {
      if (remote.authorId !== selfAuthorId || !isCanonicalPostIdHex(remote.id)) {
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

  // One-shot migration of the legacy local liked-id list into the v3 LikeSet:
  // once the session is live and the identity is unlocked, run it through the
  // SAME serialized queue as likes (so versions stay monotonic) to union
  // canonical ids into the signed LikeSet, publish, then prune the legacy ids.
  useEffect(() => {
    if (legacyLikeMigratingRef.current) return;
    if (!freenetOnline || author?.authorId === undefined || likedIds.length === 0) {
      return;
    }
    if (freenetRef.current === null) return;
    if (
      canonicalLegacyLikeIds(likedIds, canonicalIdsRef.current).length === 0
    ) {
      return;
    }
    legacyLikeMigratingRef.current = true;
    const run = likeQueueRef.current
      .then(async () => {
        const client = freenetRef.current;
        if (client === null) return;
        // Snapshot the legacy ids + canonical map together so the migration
        // folds and prunes exactly the same set (echo mappings that arrive
        // during the await cannot make prune drop an unfolded id).
        const legacySnapshot = [...likedIdsRef.current];
        const canonicalSnapshot = { ...canonicalIdsRef.current };
        const canonicalLegacy = canonicalLegacyLikeIds(
          legacySnapshot,
          canonicalSnapshot,
        );
        if (canonicalLegacy.length === 0) return;
        const result = await migrateLegacyLikeSet(
          {
            legacyIds: canonicalLegacy,
            likeSets: likeSetsRef.current,
            now: Date.now(),
          },
          {
            client,
            readLikeSets: () => client.fetchLikeSets(),
            fetchStatus: fetchFreenetIdentityStatus,
            signLikeSet: signFreenetLikeSet,
          },
        );
        // Adopt the contract value ONLY when the migration actually published
        // it: a failed publish must not show as migrated in the UI.
        if (result.migrated && result.likeSet !== null) {
          adoptLikeSets([result.likeSet]);
        }
        if (result.migrated) {
          const remainingLegacy = pruneMigratedLikedIds(
            legacySnapshot,
            canonicalSnapshot,
          );
          const kept = new Set(remainingLegacy);
          const removed = new Set(
            legacySnapshot.filter((id) => !kept.has(id)),
          );
          if (removed.size > 0) {
            const next = likedIdsRef.current.filter(
              (id) => !removed.has(id),
            );
            if (next.length !== likedIdsRef.current.length) {
              applyLikedIds(next);
            }
          }
          trace('home', 'freenet_like_migrate', {
            migrated: canonicalLegacy.length,
            dropped: result.dropped,
          });
          void publishOwnPersonBundle({
            likedPostIds: result.likeSet?.liked_post_ids ?? ownLikedPostIds(),
          });
        } else {
          trace('home', 'freenet_like_migrate_failed', {
            reason: result.reason ?? 'unknown',
          });
        }
      })
      .catch((error: unknown) => {
        trace('home', 'freenet_like_migrate_failed', {
          reason: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        legacyLikeMigratingRef.current = false;
      });
    likeQueueRef.current = run;
  }, [
    freenetOnline,
    author?.authorId,
    likedIds,
    canonicalIds,
    adoptLikeSets,
    applyLikedIds,
    ownLikedPostIds,
  ]);

  // Flush the durable pending-like queue once the session is live (mirrors
  // the pending-post flush): each entry is a desired state scoped to the
  // identity that pressed it, published through the same GET-before-sign path
  // as an online like, then its legacy fallback ids are pruned so the LikeSet
  // is the only source of truth. A failed flush arms a retry (the queue stays
  // durable) and an identity switch aborts without touching the old identity's
  // results.
  useEffect(() => {
    const flushAuthorId = author?.authorId;
    if (!freenetOnline || flushAuthorId === undefined) return;
    if (freenetRef.current === null) return;
    if (pendingLikeFlushingRef.current) return;
    pendingLikeFlushingRef.current = true;
    // A live flush supersedes any armed retry: clear the timer so a later
    // healthy run does not double-fire.
    if (pendingLikeFlushRetryRef.current !== null) {
      clearTimeout(pendingLikeFlushRetryRef.current);
      pendingLikeFlushRetryRef.current = null;
    }
    const scheduleRetry = (delay: number = PENDING_LIKE_FLUSH_RETRY_MS) => {
      if (pendingLikeFlushRetryRef.current !== null) {
        clearTimeout(pendingLikeFlushRetryRef.current);
        pendingLikeFlushRetryRef.current = null;
      }
      pendingLikeFlushRetryRef.current = setTimeout(() => {
        pendingLikeFlushRetryRef.current = null;
        setPendingLikeFlushTick((tick) => tick + 1);
      }, delay);
    };
    const legacySnapshot = [...likedIdsRef.current];
    const canonicalSnapshot = { ...canonicalIdsRef.current };
    const legacyCanonical = canonicalLegacyLikeIds(
      legacySnapshot,
      canonicalSnapshot,
    );
    const run = likeQueueRef.current
      .then(async () => {
        const client = freenetRef.current;
        if (client === null) return;
        // Identity changed before the flush started: leave the queue alone
        // (the next identity only ever processes its own entries).
        if (authorIdRef.current !== flushAuthorId) return;
        const outcome = await flushPendingTimelineLikes(
          {
            likeSets: () => likeSetsRef.current,
            authorId: flushAuthorId,
            legacyIds: legacyCanonical,
          },
          {
            client,
            readLikeSets: () => client.fetchLikeSets(),
            fetchStatus: fetchFreenetIdentityStatus,
            signLikeSet: signFreenetLikeSet,
          },
        );
        // Identity switched while the flush was in flight: do not apply the old
        // identity's results to the new identity's UI; retry for the new one.
        if (authorIdRef.current !== flushAuthorId) {
          trace('home', 'freenet_like_flush_identity_changed', {
            flushed: outcome.flushed.length,
            remaining: outcome.remaining,
          });
          // Immediate re-run for the new identity's own entries.
          scheduleRetry(0);
          return;
        }
        if (outcome.likeSets.length > 0) adoptLikeSets(outcome.likeSets);
        if (outcome.flushed.length > 0) {
          // The flush folded every canonical legacy id into the base (same
          // snapshot), so prune exactly what the fold represented.
          const remainingLegacy = pruneMigratedLikedIds(
            legacySnapshot,
            canonicalSnapshot,
          );
          const kept = new Set(remainingLegacy);
          const removed = new Set(
            legacySnapshot.filter((id) => !kept.has(id)),
          );
          if (removed.size > 0) {
            const next = likedIdsRef.current.filter((id) => !removed.has(id));
            if (next.length !== likedIdsRef.current.length) {
              applyLikedIds(next);
            }
          }
          const lastSet = outcome.likeSets.at(-1) ?? null;
          if (lastSet !== null) {
            publishOwnPersonBundle({ likedPostIds: lastSet.liked_post_ids });
          }
        }
        trace('home', 'freenet_like_flush', {
          flushed: outcome.flushed.length,
          remaining: outcome.remaining,
        });
        // Still queued for THIS identity (a failure stopped the flush): retry.
        // Entries of other identities do not trigger retries.
        if (outcome.remainingForAuthor > 0) scheduleRetry();
      })
      .catch((error: unknown) => {
        trace('home', 'freenet_like_flush_failed', {
          reason: error instanceof Error ? error.message : String(error),
        });
        scheduleRetry();
      })
      .finally(() => {
        pendingLikeFlushingRef.current = false;
      });
    likeQueueRef.current = run;
  }, [
    freenetOnline,
    author?.authorId,
    pendingLikeFlushTick,
    adoptLikeSets,
    applyLikedIds,
  ]);

  // Drop a pending flush retry timer on unmount.
  useEffect(
    () => () => {
      if (pendingLikeFlushRetryRef.current !== null) {
        clearTimeout(pendingLikeFlushRetryRef.current);
        pendingLikeFlushRetryRef.current = null;
      }
    },
    [],
  );

  const indicatorHeight = isRefreshing ? 44 : pullDistance;
  const pullState = isRefreshing
    ? 'refreshing'
    : pullDistance >= PULL_REFRESH_THRESHOLD
      ? 'ready'
      : 'idle';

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
                    detailLiked ? t.actionUnlike : t.actionLike,
                    detailLikeCountLabel,
                  )}
                  disabled={likeBusy[selectedPost.id] ?? false}
                  onClick={() => toggleLike(selectedPost.id)}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>{detailLiked ? t.actionUnlike : t.actionLike}</span>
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

          {thread.length > 0 ? (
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
                  profiles,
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
                  {/* Comment opt-in (docs §3.1): icon-only toggle next to the
                      counter, separated by a vertical rule. Default OFF, resets
                      to OFF after sending, and is never persisted. */}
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

          <ul className="entei-timeline-feed" role="list">
            {visiblePosts.map((post) => {
              const { liked, count: likeCount } = postLikeState(post.id);
              // Resolved once per row: the current profile wins (our own local
              // profile first, then the fetched/cached one), the signed `handle`
              // is the fallback (docs §10.5).
              const authorDisplay = postDisplay(post, profiles);
              // Computed once per post: the label feeds both the aria-label
              // and the badge below. Replies (local + Freenet `parent` posts)
              // share the detail thread's derivation so every device agrees.
              const commentCountLabel = formatMetricCount(
                replyCountByPost.get(post.id) ?? 0,
              );
              const likeCountLabel = formatMetricCount(likeCount);
              // Per-post comment opt-in: closed posts still open the read-only
              // thread and keep their existing comment count, with a hint that
              // new comments are off (docs §3).
              const commentsClosed = post.commentsEnabled !== true;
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
                      aria-label={actionLabel(
                        liked ? t.actionUnlike : t.actionLike,
                        likeCountLabel,
                      )}
                      disabled={likeBusy[post.id] ?? false}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleLike(post.id);
                      }}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      <span>{liked ? t.actionUnlike : t.actionLike}</span>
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
    </section>
  );
}
