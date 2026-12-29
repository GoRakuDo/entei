/**
 * Home timeline — `FeedComposer` + `TimelineFeed` as one island.
 * ---------------------------------------------------------------------------
 * Local-first: the feed renders seeded community posts (browser dev only) plus
 * whatever this device publishes. Everything the reader writes stays on the
 * device — SQLite on Tauri, localStorage in the plain browser.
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
 *   re-syncs the store and shows the refresh state briefly.
 * - **Infinite scroll** — only `INITIAL_VISIBLE_POSTS` render at first; an
 *   `IntersectionObserver` sentinel appends `LOAD_MORE_STEP` older posts each
 *   time it enters the viewport, and a terminal label closes the feed.
 * - **Desktop new-post polling** — the feed re-reads the store on an interval
 *   (plus cross-tab `storage` events) and parks whatever arrived behind a
 *   "show N new posts" pill under the composer instead of yanking the reader's
 *   scroll position. Clicking it prepends the posts and glides to the top.
 * - **Post detail** — clicking a post (or its Comment button) swaps the feed
 *   for a Twitter/X-style thread: back header, the focused post, a reply
 *   composer, and the replies below it.
 *
 * Hydration note: the device profile and the "time ago" labels only exist in
 * the browser, so both are gated behind a post-mount effect.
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
  loadDeletedTimelineIds,
  loadTimelineStateResult,
  mergePostsById,
  mergeTimelinePosts,
  readDeletedTimelineIds,
  readTimelineState,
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
import { utf8Length } from '@/features/timeline/freenet-limits';
import {
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
} from '@/features/timeline/freenet-identity';
import {
  ONBOARDING_PATH,
  resolveOnboardingRedirect,
  shouldRedirectToOnboarding,
} from '@/features/onboarding/first-run';
import { OWNER_AUTHOR_ID } from '@/features/onboarding/discord-user-id';
import {
  normalizeProfileDisplay,
  postDisplay,
  type ProfileDisplay,
} from '@/features/timeline/profile-display';
import {
  listenNakamaMasterDrop,
  listenNakamaUpdated,
  nakamaListTimeline,
  nakamaMasterDrop,
  nakamaPublishComment,
  nakamaPublishPost,
  nakamaSyncNow,
  nakamaToggleLike,
  prefetchNakamaAvatars,
  type FeedView as NakamaFeedView,
} from '@/features/nakama/entei-nakama-client';
import {
  mapNakamaFeed,
  timelinePostFromPublished,
} from '@/features/nakama/nakama-feed-mapping';
import {
  retryPendingNakamaPublishes,
  syncLocalProfileFromNakama,
} from '@/features/nakama/nakama-profile-sync';

/** Posts rendered before the user scrolls (the feed grows from here). */
export const INITIAL_VISIBLE_POSTS = 5;
/** Posts appended each time the scroll sentinel is reached. */
export const LOAD_MORE_STEP = 5;

interface LocalAuthor {
  name: string;
  handle: string;
  avatar: string;
  /** The local identity id of this device, when it has one. */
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

/** Finger travel (px) that turns a pull gesture into a refresh. */
export const PULL_REFRESH_THRESHOLD = 60;

/** Ceiling for the pull indicator height so the drag stays bounded. */
export const PULL_REFRESH_MAX = 96;

/** How long the "refreshing" state stays visible after release. */
const REFRESH_SETTLE_MS = 600;

/** Desktop poll cadence for "new posts" detection (reads the local store). */
export const NEW_POSTS_POLL_INTERVAL_MS = 30_000;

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
 * Generic shadcn DropdownMenu shell: it carries the destructive "Hapus" item.
 * The trigger stops click propagation so opening the menu on a feed card never
 * opens that post's detail view.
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
 * again on `onCompositionEnd` and once more on send (`clampTimelineMessage`).
 */
function draftFromChange(event: ChangeEvent<HTMLTextAreaElement>): string {
  const value = event.target.value;
  const composing =
    (event.nativeEvent as Partial<InputEvent> | undefined)?.isComposing ===
    true;
  return composing ? value : clampTimelineDraft(value);
}

/** True when the current history entry is the one `openPost` pushed for a thread. */
function hasTimelineHistoryEntry(): boolean {
  return readTimelinePostMarker() !== null;
}

/**
 * The `history.state` value for a thread entry: the timeline marker plus the
 * title bar's own cursor.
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
 * (empty).
 */
const INITIAL_ONBOARDING_GATE: OnboardingGate = 'checking';

/** Default redirect: replace (not push) so Back from onboarding cannot bounce. */
function defaultOnboardingRedirect(path: string): void {
  window.location.replace(path);
}

/**
 * Last painted feed session, kept in module memory so a remount can paint it
 * at once.
 *
 * Astro's `<ClientRouter />` re-swaps the Home page on every `popstate` —
 * closing a post thread (`history.back()`), or coming back from settings or
 * profile — which remounts this island. Without a snapshot the fresh state
 * starts empty and the already-loaded feed flashes the skeleton for ~1s.
 *
 * Browser-only: on the server (`typeof window === 'undefined'`) the cache is
 * never read or written, so the prerendered HTML and the first hydration stay
 * byte-identical and the very first launch still shows the skeleton.
 */
interface TimelineSessionSnapshot {
  posts: TimelinePost[];
  comments: TimelineComment[];
  likedIds: string[];
  nakamaActive: boolean;
  nakamaLikeCounts: Record<string, number>;
  nakamaFeed: NakamaFeedView | null;
  author: LocalAuthor | null;
  authorId: string | undefined;
  onboardingPassed: boolean;
  now: number;
}

let timelineSessionCache: TimelineSessionSnapshot | null = null;

/** Drop the cached session (account switch / test isolation). */
export function resetTimelineSessionCacheForTest(): void {
  timelineSessionCache = null;
}

export interface TimelineFeedProps {
  /** Redirect hook (defaults to `location.replace`); tests inject a spy. */
  onRedirectToOnboarding?: (path: string) => void;
}

export default function TimelineFeed({
  onRedirectToOnboarding = defaultOnboardingRedirect,
}: TimelineFeedProps = {}) {
  // Snapshot of the previous mount's painted feed, captured once per mount.
  // `null` on SSR and on the very first launch, so the skeleton still shows
  // only when no data has ever been loaded.
  const [restoredSession] = useState<TimelineSessionSnapshot | null>(() =>
    typeof window === 'undefined' ? null : timelineSessionCache,
  );
  // First-run gate: desktop Tauri with no identity cannot stay on Home.
  const [onboardingGate, setOnboardingGate] = useState<OnboardingGate>(() =>
    restoredSession !== null && restoredSession.onboardingPassed
      ? 'show'
      : INITIAL_ONBOARDING_GATE,
  );
  // The Home page is prerendered, so the initial locale must match the server
  // HTML. The mount effect below adopts the stored locale.
  const [locale, setLocale] = useState<Locale>('id');
  const [author, setAuthor] = useState<LocalAuthor | null>(
    () => restoredSession?.author ?? null,
  );
  const [localPosts, setLocalPosts] = useState<TimelinePost[]>(
    () => restoredSession?.posts ?? [],
  );
  // Ids this device deleted (posts and replies). Tombstones hide the row
  // immediately and survive a reload.
  const [deletedIds, setDeletedIds] = useState<string[]>(() =>
    readDeletedTimelineIds(),
  );
  const deletedIdsRef = useRef<string[]>(deletedIds);
  const [likedIds, setLikedIds] = useState<string[]>(
    () => restoredSession?.likedIds ?? [],
  );
  const likedIdsRef = useRef<string[]>(restoredSession?.likedIds ?? []);
  const [comments, setComments] = useState<TimelineComment[]>(
    () => restoredSession?.comments ?? [],
  );
  // Post detail view: `null` is the feed, an id is that post's thread.
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [draft, setDraft] = useState('');
  // Per-post comment opt-in while composing. Default OFF and never persisted:
  // the toggle resets to OFF after the post is sent.
  const [commentsOptIn, setCommentsOptIn] = useState(false);
  const [now, setNow] = useState<number | null>(
    () => restoredSession?.now ?? null,
  );
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_POSTS);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  // First-load gate (skeleton): a restored session already has its rows, so it
  // paints immediately instead of flashing the skeleton.
  const [localLoaded, setLocalLoaded] = useState<boolean>(
    () => restoredSession !== null,
  );
  const [localLoadFailed, setLocalLoadFailed] = useState(false);
  // Nakama P2P state (Tauri only; the plain browser never flips this on).
  const [nakamaActive, setNakamaActive] = useState<boolean>(
    () => restoredSession?.nakamaActive ?? false,
  );
  const [nakamaLikeCounts, setNakamaLikeCounts] = useState<Record<string, number>>(
    () => restoredSession?.nakamaLikeCounts ?? {},
  );
  const nakamaActiveRef = useRef(restoredSession?.nakamaActive ?? false);
  const nakamaFeedRef = useRef<NakamaFeedView | null>(
    restoredSession?.nakamaFeed ?? null,
  );
  const nakamaRequestSeqRef = useRef(0);
  const nakamaRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // First load in progress: the local store read has not settled yet.
  const firstLoadPending = !localLoaded;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Serializes like writes so rapid presses cannot race.
  const likeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const rootRef = useRef<HTMLElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // Posts the reader has not accepted yet. The snapshot is the parked payload;
  // `showNewPosts` re-reads the store and merges by id on top of it, so a write
  // made while the pill was waiting is never dropped.
  const pendingSnapshotRef = useRef<TimelinePost[] | null>(null);
  const pendingLikesRef = useRef<string[]>([]);
  const localPostsRef = useRef<TimelinePost[]>(
    restoredSession?.posts ?? [],
  );
  const commentsRef = useRef<TimelineComment[]>(
    restoredSession?.comments ?? [],
  );
  // Identity id, readable after awaits.
  const authorIdRef = useRef<string | undefined>(
    restoredSession?.authorId ?? author?.authorId,
  );
  // The onboarding redirect hook, readable from the long-lived mount effect
  // without making that effect re-run when a parent passes a new closure.
  const onRedirectRef = useRef(onRedirectToOnboarding);
  useEffect(() => {
    onRedirectRef.current = onRedirectToOnboarding;
  }, [onRedirectToOnboarding]);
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
    setComments(result.state.comments);
    setNow(Date.now());
    setVisibleCount(INITIAL_VISIBLE_POSTS);
    return result.state;
  }, []);

  /** Map one resolved Nakama feed into the existing timeline state shapes. */
  // SOURCE OF TRUTH (Tauri/Nakama): `nakama.db` via the plugin is the ONLY
  // timeline source of truth. The old local `entei.db` timeline store is a
  // browser-only fallback (never a second source of truth); a failed Nakama
  // read keeps the current Nakama view and never merges local rows back in.
  const applyNakamaFeed = useCallback((feed: NakamaFeedView) => {
    const mapped = mapNakamaFeed(feed);
    setLocalPosts(mapped.posts);
    setComments(mapped.comments);
    setLikedIds(mapped.likedIds);
    likedIdsRef.current = mapped.likedIds;
    setNakamaLikeCounts(mapped.likeCounts);
    setLocalLoadFailed(false);
    setNow(Date.now());
    return mapped;
  }, []);

  /**
   * Reload the Nakama feed (Tauri only). Returns true when a FeedView arrived;
   * a failed request keeps the current view and reports false so callers can
   * keep the local fallback untouched.
   */
  const refreshFromNakamaFeed = useCallback(async (): Promise<boolean> => {
    if (!isTauri()) return false;
    const seq = ++nakamaRequestSeqRef.current;
    const feed = await nakamaListTimeline({ days: 14, limit: 200 });
    if (feed === null) {
      trace('home', 'nakama_timeline_load_failed', {});
      return false;
    }
    if (seq !== nakamaRequestSeqRef.current) return true;
    nakamaActiveRef.current = true;
    setNakamaActive(true);
    nakamaFeedRef.current = feed;
    const mapped = applyNakamaFeed(feed);
    void prefetchNakamaAvatars(mapped.avatarHashes).then((updated) => {
      if (!updated || nakamaFeedRef.current !== feed) return;
      applyNakamaFeed(feed);
    });
    return true;
  }, [applyNakamaFeed]);

  /** Debounced realtime refresh for `entei-nakama:updated` / `master-drop`. */
  const scheduleNakamaRefresh = useCallback(() => {
    if (nakamaRefreshTimerRef.current !== null) {
      clearTimeout(nakamaRefreshTimerRef.current);
    }
    nakamaRefreshTimerRef.current = setTimeout(() => {
      nakamaRefreshTimerRef.current = null;
      void refreshFromNakamaFeed().then((ok) => {
        if (ok) setLocalLoaded(true);
      });
    }, 250);
  }, [refreshFromNakamaFeed]);

  useEffect(() => {
    nakamaActiveRef.current = nakamaActive;
  }, [nakamaActive]);

  // Realtime Nakama events (Tauri only): both update events and Owner
  // master-drop orders reload the feed after a short debounce.
  useEffect(() => {
    if (!isTauri()) return;
    const offUpdated = listenNakamaUpdated(() => scheduleNakamaRefresh());
    const offMasterDrop = listenNakamaMasterDrop(() => scheduleNakamaRefresh());
    return () => {
      offUpdated();
      offMasterDrop();
      if (nakamaRefreshTimerRef.current !== null) {
        clearTimeout(nakamaRefreshTimerRef.current);
        nakamaRefreshTimerRef.current = null;
      }
    };
  }, [scheduleNakamaRefresh]);

  // First-run gate (Tauri: desktop and Android): resolve the gate once per
  // mount before the feed can paint. `resolveOnboardingRedirect` returns `false`
  // without any IPC in a plain browser, so the dev feed appears immediately
  // there; on Tauri it costs one status round trip and a missing identity
  // redirects.
  const onboardingProbeRef = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    if (onboardingGate !== 'checking') return;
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
    // ready the instant the feed mounts.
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
    // the Discord avatar a previous sign-in already saved on disk.
    void adoptSavedDiscordAvatarOnce().then((avatar) => {
      if (cancelled || avatar === null) return;
      setAuthor((current) => (current === null ? current : { ...current, avatar }));
    });
    void (async () => {
      // The identity id is resolved first so the local profile cache is bound
      // before a cleared-localStorage device reads SQLite.
      const status = await fetchFreenetIdentityStatus();
      if (cancelled) return;
      const authorId = status?.authorId ?? undefined;
      // Restored-session guard: a cached mount skips the onboarding probe
      // effect, so re-check the identity here. A missing/locked identity still
      // redirects before Home stays painted; a different account discards the
      // cache so no rows from the old account can linger.
      if (restoredSession !== null) {
        if (
          restoredSession.onboardingPassed &&
          shouldRedirectToOnboarding({
            runtimeAvailable: identityRuntimeAvailable(),
            status,
          })
        ) {
          setOnboardingGate('redirecting');
          timelineSessionCache = null;
          trace('home', 'onboarding_redirect', {});
          onRedirectRef.current(ONBOARDING_PATH);
          return;
        }
        // A transient IPC failure (`status === null`) must never drop the
        // cached session: only a CONFIRMED different identity discards it.
        if (status !== null && restoredSession.authorId !== authorId) {
          timelineSessionCache = null;
          authorIdRef.current = authorId;
          localPostsRef.current = [];
          commentsRef.current = [];
          likedIdsRef.current = [];
          nakamaActiveRef.current = false;
          nakamaFeedRef.current = null;
          setLocalPosts([]);
          setComments([]);
          setLikedIds([]);
          setNakamaActive(false);
          setNakamaLikeCounts({});
          setLocalLoaded(false);
        }
      }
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
        if (isTauri()) {
          // Retry any onboarding publish that did not finish, then reconcile the
          // local profile with the latest network profile (skips unsaved edits).
          void retryPendingNakamaPublishes();
          void syncLocalProfileFromNakama();
        }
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
      const hasLocalContent =
        state !== null && (state.posts.length > 0 || state.comments.length > 0);
      if (isTauri()) {
        // Cached/local rows show immediately; a blank device keeps the skeleton
        // until the first Nakama FeedView (or its failure) settles.
        if (hasLocalContent) setLocalLoaded(true);
        await refreshFromNakamaFeed();
        if (cancelled) return;
      }
      setLocalLoaded(true);
      // Restore the view the CURRENT history entry describes.
      const marker = readTimelinePostMarker();
      const markerInNakama =
        marker !== null &&
        (nakamaFeedRef.current?.posts.some((post) => post.id === marker) ?? false);
      const markerInLocal =
        marker !== null &&
        state !== null &&
        mergeTimelinePosts(state.posts).some((post) => post.id === marker);
      if (marker !== null && (markerInNakama || markerInLocal)) {
        setSelectedPostId(marker);
      }
      trace('home', 'feed_ready', {
        posts: nakamaFeedRef.current?.posts.length ?? state?.posts.length ?? 0,
        likes:
          nakamaFeedRef.current !== null
            ? nakamaFeedRef.current.posts.filter((post) => post.likedByMe).length
            : (state?.likedIds.length ?? 0),
        comments: state?.comments.length ?? 0,
        hasProfileName: profile.name.trim().length > 0,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [syncFromStorage, refreshFromNakamaFeed]);

  // Boot cover: release only after the identity gate settled on 'show' AND the
  // initial feed state has been read. A redirect keeps the cover up.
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
    commentsRef.current = comments;
  }, [comments]);
  useEffect(() => {
    deletedIdsRef.current = deletedIds;
  }, [deletedIds]);
  useEffect(() => {
    likedIdsRef.current = likedIds;
  }, [likedIds]);
  // Mirror every painted state change into the cross-remount snapshot so the
  // next mount (ClientRouter page swap / back from a thread) has the latest
  // feed ready before its first paint.
  useEffect(() => {
    if (
      !localLoaded ||
      typeof window === 'undefined' ||
      onboardingGate === 'redirecting'
    ) {
      return;
    }
    timelineSessionCache = {
      posts: localPosts,
      comments,
      likedIds,
      nakamaActive,
      nakamaLikeCounts,
      nakamaFeed: nakamaFeedRef.current,
      author,
      authorId: author?.authorId ?? authorIdRef.current,
      onboardingPassed: onboardingGate === 'show',
      now: now ?? Date.now(),
    };
  }, [
    localLoaded,
    localPosts,
    comments,
    likedIds,
    nakamaActive,
    nakamaLikeCounts,
    author,
    onboardingGate,
    now,
  ]);

  /**
   * The picture to show for one post: our own rows follow the LOCAL picture so
   * changing it in the profile editor updates every past post immediately.
   */
  const avatarFor = useCallback(
    (post: { authorId?: string | null; avatar: string }): string => {
      const isOwnPost =
        author !== null &&
        typeof post.authorId === 'string' &&
        post.authorId.length > 0 &&
        post.authorId === author.authorId;
      // Nakama rows already carry the latest profile's avatar (blob cache);
      // never replace a resolved one with a stale local guess. Only an empty
      // remote avatar (blob missing / not yet resolved) falls back to the local
      // picture on our own rows so the card never renders an empty hexagon.
      if (nakamaActive) {
        if (post.avatar.length > 0) return post.avatar;
        return isOwnPost ? author.avatar : post.avatar;
      }
      if (isOwnPost) return author.avatar;
      return post.avatar;
    },
    [author, nakamaActive],
  );

  /**
   * The display name + handle to show for one post: this device's own rows use
   * the current local profile, everything else uses the post's own values.
   * In Nakama mode every row follows the feed's latest `profile.core`.
   */
  const displayFor = useCallback(
    (post: { authorId?: string | null; authorName: string; authorHandle: string }): ProfileDisplay => {
      if (nakamaActive) return postDisplay(post);
      if (
        author !== null &&
        typeof post.authorId === 'string' &&
        post.authorId.length > 0 &&
        post.authorId === author.authorId
      ) {
        const local = normalizeProfileDisplay(author.name, author.handle);
        if (local.name.length > 0 || local.handle.length > 0) return local;
      }
      return postDisplay(post);
    },
    [author, nakamaActive],
  );

  const t = getDictionary(locale).timeline;
  // Device-local delete tombstones as a set for O(1) row/comment filtering.
  const deletedIdSet = useMemo(() => new Set(deletedIds), [deletedIds]);
  /** True when the row (its own id or its wire id) was deleted here. */
  const isDeletedEntry = useCallback(
    (id: string, wireId?: string): boolean => {
      if (deletedIdSet.has(id)) return true;
      if (wireId !== undefined && deletedIdSet.has(wireId)) return true;
      return false;
    },
    [deletedIdSet],
  );
  const feed = useMemo(
    () =>
      mergeTimelinePosts(localPosts).filter(
        (post) => !isDeletedEntry(post.id, post.wireId),
      ),
    [localPosts, isDeletedEntry],
  );
  const canPublish = clampTimelineMessage(draft).length > 0;
  const visiblePosts = useMemo(
    () => feed.slice(0, visibleCount),
    [feed, visibleCount],
  );
  const hasMore = visibleCount < feed.length;

  // Post detail view data. `selectedPost` is null when the id no longer exists
  // (e.g. it was deleted), which falls back to the feed.
  const selectedPost = useMemo(
    () =>
      selectedPostId === null
        ? null
        : (feed.find((post) => post.id === selectedPostId) ?? null),
    [feed, selectedPostId],
  );
  // Local comments and dev seeds grouped by post id once.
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
  // Thread replies for a post: local replies + dev seeds, oldest first.
  const threadCommentsFor = useCallback(
    (post: TimelinePost): TimelineComment[] => {
      const merged = mergeCommentsById(
        localCommentsByPost.get(post.id) ?? [],
        [],
      );
      const seeds = seedCommentsByPost.get(post.id) ?? [];
      return [...merged, ...seeds]
        .sort((a, b) => a.createdAt - b.createdAt)
        .filter((comment) => !isDeletedEntry(comment.id, comment.wireId));
    },
    [localCommentsByPost, seedCommentsByPost, isDeletedEntry],
  );
  const thread = useMemo(
    () => (selectedPost === null ? [] : threadCommentsFor(selectedPost)),
    [selectedPost, threadCommentsFor],
  );
  // Same rule for the thread: cached replies show at once.
  const threadFirstLoadPending = !localLoaded;
  // Comment counts for the visible feed cards, derived once per render.
  const replyCountByPost = useMemo(() => {
    const counts = new Map<string, number>();
    for (const post of visiblePosts) {
      counts.set(post.id, threadCommentsFor(post).length);
    }
    return counts;
  }, [visiblePosts, threadCommentsFor]);
  // Replies written on this device live in the local store; the bundled seeds
  // do not.
  const localCommentIds = useMemo(
    () => new Set(comments.map((comment) => comment.id)),
    [comments],
  );
  /**
   * Derived like state for a post: the dev seed baseline plus any local like
   * press (append-only: a press is never retracted).
   */
  const derivedLikeState = useCallback(
    (postId: string): { liked: boolean; count: number } => {
      const localLiked = likedIds.includes(postId);
      if (nakamaActive) {
        // Real unique like count from the latest FeedView; our own gold Active
        // state comes from `likedByMe` (mirrored into `likedIds`).
        return {
          liked: localLiked,
          count: nakamaLikeCounts[postId] ?? (localLiked ? 1 : 0),
        };
      }
      const seedBaseline = timelineSeedsEnabled()
        ? (TIMELINE_SEED_LIKE_COUNTS[postId] ?? 0)
        : 0;
      return {
        liked: localLiked,
        count: seedBaseline + (localLiked ? 1 : 0),
      };
    },
    [likedIds, nakamaActive, nakamaLikeCounts],
  );
  /** Display like state for a post. */
  const postLikeState = useCallback(
    (postId: string): { liked: boolean; count: number } =>
      derivedLikeState(postId),
    [derivedLikeState],
  );
  // The thread header's author block, resolved once per render.
  const selectedPostDisplay =
    selectedPost === null ? null : displayFor(selectedPost);
  const canReply = clampTimelineComment(replyDraft).length > 0;
  const isDetail = selectedPost !== null;
  // Comments are open by default and closed only when a post explicitly
  // carries `commentsEnabled: false`.
  const selectedCommentsOpen = selectedPost?.commentsEnabled !== false;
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
    // In Nakama mode realtime events reload the feed directly (no local poll
    // pill), so the SQLite diff must stay quiet.
    if (nakamaActiveRef.current) return;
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
    void (async () => {
      if (isTauri() && nakamaActiveRef.current) {
        // Pull-to-refresh: ask Nakama to sync with peers, then reload feed.
        await nakamaSyncNow();
        const refreshed = await refreshFromNakamaFeed();
        if (refreshed) return;
      }
      await syncFromStorage();
    })();
    trace('home', 'refresh', { posts: localPostsRef.current.length });
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      refreshingRef.current = false;
      setIsRefreshing(false);
    }, REFRESH_SETTLE_MS);
  }, [syncFromStorage, refreshFromNakamaFeed]);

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

  const handlePublish = useCallback(
    (event: React.SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (author === null) return;
      const postAuthor = storableAuthor(author);
      if (isTauri() && nakamaActiveRef.current) {
        const message = clampTimelineMessage(draft);
        if (message.length === 0) return;
        const commentsEnabled = commentsOptIn === true;
        void (async () => {
          try {
            const published = await nakamaPublishPost({
              message,
              commentsEnabled,
            });
            setDraft('');
            setCommentsOptIn(false);
            pendingSnapshotRef.current = null;
            pendingLikesRef.current = [];
            setPendingCount(0);
            setVisibleCount((count) => count + 1);
            const refreshed = await refreshFromNakamaFeed();
            if (!refreshed) {
              const optimistic = timelinePostFromPublished(
                published,
                {
                  name: postAuthor.name,
                  handle: postAuthor.handle,
                  avatar: postAuthor.avatar,
                  authorId: author.authorId,
                },
                commentsEnabled,
              );
              setLocalPosts((current) => mergePostsById([optimistic], current));
            }
            trace('home', 'post_publish', {
              postId: published.id,
              length: message.length,
              author: postAuthor.name,
              commentsEnabled,
              totalPosts: localPostsRef.current.length + 1,
            });
          } catch (error) {
            trace('home', 'post_publish_failed', {
              length: message.length,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        })();
        return;
      }
      if (isTauri()) {
        // Desktop: persist to SQLite and adopt the DB-assigned id so likes and
        // the detail view stay keyed to the persisted row.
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
    },
    [
      author,
      draft,
      localPosts,
      likedIds,
      comments,
      persist,
      commentsOptIn,
      refreshFromNakamaFeed,
    ],
  );

  /**
   * Local like write (dev seeds, local posts, offline). Updates the liked-id
   * store on both runtimes so the press is not lost.
   */
  const toggleFallbackLike = useCallback(
    async (postId: string, nextLiked: boolean): Promise<void> => {
      const run = likeQueueRef.current.then(async () => {
        if (isTauri()) {
          const base = likedIdsRef.current;
          const next = nextLiked
            ? base.includes(postId)
              ? base
              : [...base, postId]
            : base.filter((id) => id !== postId);
          const saved = await writeLikedIdsDb(next);
          if (!saved) {
            // Corrupt/quarantined KV: keep the like in memory instead of
            // silently dropping the press.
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
      likeQueueRef.current = run.catch(() => undefined);
      await run;
    },
    [comments, localPosts, persist],
  );

  const toggleLike = useCallback(
    (postId: string) => {
      // Append-only likes: an already-active like cannot be retracted, so a
      // press is a no-op (no toggle, no error, the button stays gold).
      if (derivedLikeState(postId).liked) {
        trace('home', 'like_already_active', { postId });
        return;
      }
      if (isTauri() && nakamaActiveRef.current) {
        const run = likeQueueRef.current.then(async () => {
          try {
            await nakamaToggleLike({ targetId: postId });
            const nextLiked = likedIdsRef.current.includes(postId)
              ? likedIdsRef.current
              : [...likedIdsRef.current, postId];
            likedIdsRef.current = nextLiked;
            setLikedIds(nextLiked);
            setNakamaLikeCounts((current) => ({
              ...current,
              [postId]: (current[postId] ?? 0) + 1,
            }));
            pendingSnapshotRef.current = null;
            pendingLikesRef.current = [];
            setPendingCount(0);
            trace('home', 'like_toggle', {
              postId,
              liked: true,
              likes: nextLiked.length,
              transport: 'nakama',
            });
            await refreshFromNakamaFeed();
          } catch (error) {
            trace('home', 'like_toggle_failed', {
              postId,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        });
        likeQueueRef.current = run.catch(() => undefined);
        return;
      }
      void toggleFallbackLike(postId, true);
    },
    [derivedLikeState, toggleFallbackLike, refreshFromNakamaFeed],
  );

  /**
   * Delete one post or reply (owner-only moderation, local only).
   *
   * 1. Tombstone the row on this device immediately and persist it so a reload
   *    stays clean.
   * 2. On Tauri soft-delete the SQLite row (outbox cancel + tombstone in one
   *    transaction); on failure roll the tombstone back and raise an error.
   * 3. On the plain browser drop the rows from the persisted local store too.
   */
  const deleteTimelineEntry = useCallback(
    (entry: {
      ids: string[];
      localId: string | null;
      canonicalId: string | null;
    }) => {
      if (entry.ids.length === 0) return;
      const selfAuthorId = author?.authorId ?? authorIdRef.current ?? null;
      // Owner-only moderation: never run for a non-owner.
      if (selfAuthorId !== OWNER_AUTHOR_ID) {
        trace('home', 'timeline_delete_unauthorized', { ids: entry.ids });
        return;
      }
      const tombstone = entry.ids;
      const localId = entry.localId;
      const wireId = entry.canonicalId;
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
      void (async () => {
        // Nakama mode: Owner MasterControl physical drop of the file (the
        // service also drops its children/history while profile.core stays).
        if (isTauri() && nakamaActiveRef.current) {
          const target = wireId ?? localId ?? entry.ids[0] ?? '';
          try {
            await nakamaMasterDrop({ scope: 'file', target });
          } catch (error) {
            trace('home', 'timeline_delete_failed', {
              canonicalId: target,
              reason: error instanceof Error ? error.message : String(error),
            });
            applyDeleted(false);
            toast.error(t.deleteFailed);
            return;
          }
          setLocalPosts((current) => current.filter((p) => !tombstone.includes(p.id)));
          setComments((current) => current.filter((c) => !tombstone.includes(c.id)));
          trace('home', 'timeline_delete_complete', {
            canonicalId: target,
            transport: 'nakama',
          });
          await refreshFromNakamaFeed();
          return;
        }
        // Local row: SQLite soft delete + tombstone in one tx.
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
          return;
        }
        // Plain browser: drop the rows from the persisted local store (a
        // tombstone alone would vanish with a cleared cache and the row would
        // come back on reload).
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
      })();
    },
    [author, persist, t.deleteFailed, refreshFromNakamaFeed],
  );

  const handleDeletePost = useCallback(
    (post: TimelinePost) => {
      deleteTimelineEntry({
        ids: post.wireId !== undefined ? [post.id, post.wireId] : [post.id],
        localId: post.id,
        canonicalId: post.wireId ?? null,
      });
    },
    [deleteTimelineEntry],
  );

  const handleDeleteComment = useCallback(
    (comment: TimelineComment) => {
      deleteTimelineEntry({
        ids: comment.wireId !== undefined ? [comment.id, comment.wireId] : [comment.id],
        localId: comment.id,
        canonicalId: comment.wireId ?? null,
      });
    },
    [deleteTimelineEntry],
  );

  // Note: replies live in the post detail view — the feed's "Comment" button
  // opens that post's thread, so the button never lands on a dead end.
  const openPost = useCallback(
    (postId: string) => {
      // Re-entry guard: a double click (or a double Enter) must not stack a
      // second thread entry — Back would then need two presses to leave.
      if (selectedPostId !== null) return;
      setReplyDraft('');
      setSelectedPostId(postId);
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
      // This write is not a navigation: announce the change so the title bar
      // re-reads the entry.
      window.dispatchEvent(new CustomEvent(HISTORY_CHANGED_EVENT));
    },
    [selectedPostId],
  );

  const closePost = useCallback(() => {
    trace('home', 'post_close', { postId: selectedPostId });
    setSelectedPostId(null);
    setReplyDraft('');
    // `openPost` pushed a history entry so the browser Back button could leave
    // the thread. Closing from the header control has to consume that entry.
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
  // anything else is the feed.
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
      if (isTauri() && nakamaActiveRef.current) {
        const message = clampTimelineComment(replyDraft);
        if (message.length === 0) return;
        const replyToCopy = clampTimelineMessage(selectedPost.message);
        void (async () => {
          try {
            await nakamaPublishComment({
              parentPostId: selectedPostId,
              message,
              ...(replyToCopy.length > 0 ? { replyToCopy } : {}),
            });
            setReplyDraft('');
            setNow(Date.now());
            const refreshed = await refreshFromNakamaFeed();
            if (!refreshed) {
              const comment = createTimelineComment(selectedPostId, message, replyAuthor);
              if (comment !== null) {
                setComments((current) => mergeCommentsById(current, [], comment));
              }
            }
            trace('home', 'comment_publish', {
              postId: selectedPostId,
              length: message.length,
              replies:
                commentsRef.current.filter((item) => item.postId === selectedPostId).length +
                1,
            });
          } catch (error) {
            trace('home', 'comment_publish_failed', {
              postId: selectedPostId,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        })();
        return;
      }
      if (isTauri()) {
        void (async () => {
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
          trace('home', 'comment_publish', {
            postId: selectedPostId,
            commentId: comment.id,
            length: comment.text.length,
            replies:
              comments.filter((item) => item.postId === selectedPostId).length + 1,
          });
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
      trace('home', 'comment_publish', {
        postId: selectedPostId,
        commentId: comment.id,
        length: comment.text.length,
        replies: next.filter((item) => item.postId === selectedPostId).length,
      });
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
      refreshFromNakamaFeed,
    ],
  );

  const indicatorHeight = isRefreshing ? 44 : pullDistance;
  const pullState = isRefreshing
    ? 'refreshing'
    : pullDistance >= PULL_REFRESH_THRESHOLD
      ? 'ready'
      : 'idle';
  const isContractOwner = author?.authorId === OWNER_AUTHOR_ID;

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
                  className="entei-timeline-action entei-timeline-action--icon-only"
                  aria-label={t.actionShare}
                  title={t.actionShare}
                  disabled
                >
                  <Share2 size={14} aria-hidden="true" />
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
                // row signed by this identity. Nakama rows already carry the
                // latest profile, so they never use the local override.
                const own =
                  !nakamaActive &&
                  author !== null &&
                  (localCommentIds.has(comment.id) ||
                    (author.authorId !== undefined &&
                      comment.authorId === author.authorId))
                    ? author
                    : null;
                const commentDisplay =
                  own !== null
                    ? normalizeProfileDisplay(own.name, own.handle)
                    : postDisplay({
                        authorId: comment.authorId,
                        authorName: comment.author.name,
                        authorHandle: comment.author.handle,
                      });
                return (
                  <li className="entei-timeline-comment" key={comment.id}>
                    <HexAvatar
                      className="entei-timeline-avatar"
                      src={own !== null ? own.avatar : comment.author.avatar}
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
          ) : feed.length === 0 && localLoadFailed ? (
            /* A failed read (unreadable store) is not a true empty feed: show
               a retry state instead of "no posts". */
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
              // Resolved once per row: our own local profile first, the
              // stored values otherwise.
              const authorDisplay = displayFor(post);
              // Computed once per post: the label feeds both the aria-label
              // and the badge below.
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
                      className="entei-timeline-action entei-timeline-action--icon-only"
                      aria-label={t.actionShare}
                      title={t.actionShare}
                      disabled
                    >
                      <Share2 size={14} aria-hidden="true" />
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
