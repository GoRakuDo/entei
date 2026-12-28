/**
 * Freenet profiles — runtime wiring (IPC + SQLite + the WS client).
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.5.
 *
 * `freenet-profile.ts` holds the pure rules (parsing, display fallback, cache
 * freshness, the publish order) and this module is the thin glue that supplies
 * them with the real ports:
 *
 * - instance ids come from Rust (`freenet_profile_contract_id`) because the
 *   derivation needs blake3 over the embedded WASM's code hash;
 * - the signed state comes from Rust (`freenet_profile_publish`) — JS never
 *   builds a payload;
 * - the UPDATE is sent here, over the same WebSocket transport the reader uses
 *   (one WS client implementation in the app);
 * - the cache is `freenet_profiles` in the embedded SQLite database.
 *
 * Everything is best effort: no node, a locked identity or an unreachable peer
 * leaves the feed showing the signed `handle`, with a trace entry and no toast.
 * ---------------------------------------------------------------------------
 */

import {
  dbGetFreenetProfileAvatars,
  dbGetFreenetProfiles,
  dbListTimelineLikes,
  dbUpsertFreenetProfile,
  isTauri,
} from '@/features/player/tauri-bridge';
import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import {
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  isUnknownExpectedAuthorArg,
} from './freenet-identity';
import { deriveLastActivityFromRecords, type ActivityRecordLike } from './freenet-activity';
import { loadTimelineState } from './timeline-store';
import {
  applyCachedAvatars,
  avatarDataUrl,
  decodeSharedAvatar,
  FreenetAvatarUrls,
  shareLocalAvatar,
  type AvatarShareResult,
} from './freenet-avatar';
import {
  applyHydratedLocalProfile,
  createInitialProfile,
  deriveAutoProfileUsername,
  hasUnpublishedLocalProfileChanges,
  isBundledProfileAvatar,
  isLegacyDerivedUsername,
  localAvatarEditedAt,
  markLocalAvatarEdited,
  markLocalProfileSynced,
  migrateLegacyIdentityHandlePin,
  notifyProfileChanged,
  readLocalProfile,
  replaceLegacyDerivedUsername,
  syncLocalProfileUsername,
} from '@/features/player/profile/profile-store';
import {
  FreenetProfileClient,
  accountAvatarSupersedesLocal,
  accountProfileName,
  canAutoPublishIntoEmptyContract,
  chooseAccountAvatar,
  isPlaceholderHandle,
  isPlaceholderName,
  migrateRetiredProfileWith,
  parseFreenetProfile,
  parseFreenetProfileState,
  profileHandleSlug,
  profileLastActiveAt,
  publishOwnProfile,
  resolveFeedProfiles,
  resolvePublishHandle,
  type CachedFreenetProfile,
  type FreenetProfile,
  type ProfileDisplay,
  type PublishOwnProfileOutcome,
} from './freenet-profile';
export { accountAvatarSupersedesLocal } from './freenet-profile';

/** One client for the whole session (it reconnects on demand). */
let client: FreenetProfileClient | null = null;

function profileClient(): FreenetProfileClient {
  if (client === null) client = new FreenetProfileClient();
  return client;
}

/**
 * Whether profiles can be resolved at all in this runtime.
 *
 * Both halves need the Tauri runtime (desktop and Android): the instance id
 * comes from a Rust command (JS has no blake3) and the cache is SQLite. The
 * browser build shows the signed `handle` for every author, which is the same
 * fallback an unfetched author gets.
 */
export function profileRuntimeAvailable(): boolean {
  return identityRuntimeAvailable();
}

/** `freenet_profile_contract_id` — the instance id for one author. */
export async function freenetProfileContractId(
  authorId: string,
): Promise<string | null> {
  if (!profileRuntimeAvailable() || authorId.length === 0) return null;
  try {
    const raw = await tracedInvoke('freenet_profile_contract_id', { authorId });
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** The cached rows for `authorIds`, keyed by author. */
async function readCachedProfiles(
  authorIds: readonly string[],
): Promise<Map<string, CachedFreenetProfile>> {
  const byAuthor = new Map<string, CachedFreenetProfile>();
  if (!isTauri() || authorIds.length === 0) return byAuthor;
  try {
    const rows = await dbGetFreenetProfiles([...authorIds]);
    for (const row of rows) {
      byAuthor.set(row.authorId, {
        authorId: row.authorId,
        version: row.version,
        handle: row.handle,
        displayName: row.displayName,
        bio: row.bio,
        avatarMime: row.avatarMime,
        fetchedAt: row.fetchedAt,
      });
    }
  } catch (error) {
    // An unavailable cache only costs a GET; the feed keeps its fallback. It is
    // traced because a REJECTED command (a missing ACL entry in the database
    // plugin) looks exactly like an empty cache, and silence there means the
    // version rule quietly degrades to "1" forever.
    trace('profile', 'freenet_profile_cache_read_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return byAuthor;
}

/**
 * Persist one fetched/published profile.
 *
 * The DISPLAY values come from `row` (already normalized by
 * `profileDisplayFrom`: an empty `display_name` falls back to the handle, and the
 * handle reads `@…`), never from the raw signed fields. Writing them raw made a
 * profile with an empty `display_name` render as a nameless card on every later
 * launch — and an equal version is never re-fetched, so it could not heal.
 *
 * This is also where a **newer profile version** is discovered (it is the only
 * path that writes a row), so it is where the cached avatar must be invalidated:
 * the next `loadFeedProfileAvatars` then reads the row that was just written and
 * swaps the picture in. Without it the version-replacement path of the URL cache
 * was unreachable, and an author who changed their picture kept the old one until
 * relaunch (review MED 2).
 */
async function storeProfile(
  row: CachedFreenetProfile,
  profile: FreenetProfile,
): Promise<void> {
  if (!isTauri()) return;
  try {
    await dbUpsertFreenetProfile({
      authorId: row.authorId,
      version: row.version,
      handle: row.handle,
      displayName: row.displayName,
      bio: profile.bio,
      avatarMime: profile.avatar_mime,
      avatarBase64: profile.avatar,
      fetchedAt: row.fetchedAt,
    });
    // Only after the write landed: invalidating on a failed write would just
    // rebuild the SAME (old) bytes and lose the version check.
    invalidateFeedProfileAvatars([row.authorId]);
  } catch (error) {
    // Best effort: a cache write failure must not affect what is displayed,
    // but it IS traced (a rejected command is otherwise indistinguishable from
    // a working write).
    trace('profile', 'freenet_profile_cache_write_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Resolve the display fields for a set of authors (docs §10.5).
 *
 * The rules live in `resolveFeedProfiles` (pure, tested); this only supplies the
 * real ports: the SQLite cache, the Rust instance-id derivation and the WS GET.
 */
export async function loadFeedProfiles(
  authorIds: readonly string[],
  now: number = Date.now(),
): Promise<Map<string, ProfileDisplay>> {
  if (!profileRuntimeAvailable()) return new Map();
  return resolveFeedProfiles(authorIds, {
    readCache: async (ids) => [...(await readCachedProfiles(ids)).values()],
    contractIdFor: freenetProfileContractId,
    getProfile: (instanceId, authorId) =>
      profileClient().getProfile(instanceId, authorId),
    storeProfile: (row, profile) => storeProfile(row, profile),
    now: () => now,
  });
}

/**
 * authorId → `blob:` URL of that author's shared avatar (docs §10.7 ③).
 *
 * One cache for the whole session, keyed by author and versioned: the feed
 * re-renders on every notification, and creating a URL per render would leak
 * one blob per paint. A newer profile version replaces (and revokes) the old
 * URL. It is deliberately NOT cleared when the feed unmounts: the next mount
 * would then see `has() === true` for a revoked URL and render a broken image.
 * The bytes are small and bounded by the number of authors on screen.
 */
const avatarUrls = new FreenetAvatarUrls();

/**
 * Authors whose avatar read has COMPLETED (with or without a picture).
 *
 * This is the only "don't read again" gate, and it lives here rather than in
 * the feed so that a profile **version rise** can clear it in the same place
 * that discovers the rise. Two gates (one here, one in the component) made the
 * version-replacement path of `FreenetAvatarUrls.set` unreachable: the component
 * never asked again, so an author who changed their picture kept the old one for
 * the rest of the session.
 */
const avatarAttempted = new Set<string>();

/**
 * `freenet_profile_retired_instance_ids` — every retired profile contract
 * instance id for this identity, newest generation first (Rust owns the retired
 * code-hash list so a rotation can never miss an old generation).
 */
export async function fetchRetiredProfileInstanceIds(
  authorId: string,
): Promise<string[]> {
  if (!profileRuntimeAvailable() || authorId.length === 0) return [];
  try {
    const raw = await tracedInvoke('freenet_profile_retired_instance_ids', {
      authorId,
    });
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  } catch {
    return [];
  }
}

/** localStorage marker: authorId → retired-profile migration completed. */
export const PROFILE_RETIRED_MIGRATION_KEY =
  'entei.freenet.profile-retired-migration.v1';

function readRetiredMigrationMap(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(PROFILE_RETIRED_MIGRATION_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === true) result[key] = true;
    }
    return result;
  } catch {
    return {};
  }
}

function isProfileRetiredMigrationDone(authorId: string): boolean {
  return readRetiredMigrationMap()[authorId] === true;
}

function markProfileRetiredMigrationDone(authorId: string): void {
  try {
    const map = readRetiredMigrationMap();
    if (map[authorId] === true) return;
    map[authorId] = true;
    localStorage.setItem(PROFILE_RETIRED_MIGRATION_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the current contract being non-empty is itself the
    // idempotence guard on the next pass.
  }
}

/**
 * Self-heal an EMPTY current profile contract: when the current contract holds
 * no published profile (`null` / unparseable) and this device has a valid
 * non-placeholder local profile (real name + real handle), publish it once.
 *
 * Without this a new/rotated profile contract stayed empty forever on devices
 * whose retired generations held nothing, so every reader kept falling back to
 * the old handle signed on each post. Fail-soft and idempotent: a non-empty
 * contract returns immediately, a failed publish retries on the next hydrate.
 */
async function ensureOwnProfilePublishedWhenCurrentEmpty(authorId: string): Promise<void> {
  if (!profileRuntimeAvailable() || !isTauri()) return;
  try {
    const instanceId = await freenetProfileContractId(authorId);
    if (instanceId === null) return;
    const read = await profileClient().getState(instanceId, authorId);
    if (!read.ok) return;
    if (read.state !== null) {
      // Fail-closed: a non-null state that cannot be parsed is NOT "empty";
      // never overwrite unknown/corrupt data with this device's local profile.
      if (parseFreenetProfileState(read.state) === null) {
        trace('profile', 'freenet_profile_current_state_unparseable', { authorId });
      }
      return;
    }
    // A `not-found` on a cold start (peers: 0) may simply mean another device's
    // newer profile has not propagated yet: if THIS device already cached a
    // remote profile row (version >= 1), never push an older local UID over it.
    const cached = (await readCachedProfiles([authorId])).get(authorId);
    const hasCachedRemoteProfile = (cached?.version ?? 0) >= 1;
    if (!canAutoPublishIntoEmptyContract(read, hasCachedRemoteProfile)) {
      trace('profile', 'freenet_profile_autopublish_skipped_remote_cache', {
        authorId,
        emptyReason: read.emptyReason ?? 'unknown',
      });
      return;
    }
    const local = readLocalProfile();
    const name = local.name.trim();
    const username = profileHandleSlug(local.username ?? '');
    if (isPlaceholderName(name) || isPlaceholderHandle(username)) return;
    await publishLocalProfileSafely();
  } catch {
    // Best effort: a failed publish is retried on the next hydrate.
  }
}

/**
 * Auto-migrate this identity's profile across a profile-contract rotation.
 *
 * The current profile contract is GET first; only when it holds no profile do
 * the retired generations get read (newest first) and a valid own profile is
 * re-published to the current contract. Completion is marked only after the
 * re-publish succeeded, so a failed attempt retries next time and never loses
 * the old profile. Fail-soft: never throws.
 */
async function ensureOwnProfileMigratedFromRetired(authorId: string): Promise<void> {
  if (!profileRuntimeAvailable() || !isTauri()) return;
  try {
    const currentInstanceId = await freenetProfileContractId(authorId);
    if (currentInstanceId === null) return;
    const outcome = await migrateRetiredProfileWith({
      authorId,
      currentInstanceId,
      isAlreadyMigrated: isProfileRetiredMigrationDone,
      markMigrated: markProfileRetiredMigrationDone,
      retiredInstanceIds: fetchRetiredProfileInstanceIds,
      getState: (instanceId, id) => profileClient().getState(instanceId, id),
      publishProfile: (instanceId, profile, id) =>
        profileClient().publishProfile(instanceId, profile, id),
      trace: (event, data) => trace('profile', event, data ?? {}),
    });
    if (outcome === 'migrated') {
      // The current contract now holds the profile: drop any cached avatar so
      // the next avatar read picks up the migrated state.
      invalidateFeedProfileAvatars([authorId]);
    }
  } catch {
    // Best effort: a failed migration is retried on the next hydrate.
  }
}

/**
 * Resolve each author's last activity time from the profile contract
 * `updated_at` combined with the newest timeline record (post / reply / like)
 * for that author: `max(profile.updated_at, latestTimelineRecordAt)`.
 *
 * Timeline activity comes from local `timeline_posts` + `timeline_likes`
 * (`createdAt` as `kind: 'like'`) plus any `remoteRecords` the caller passes
 * (the feed's remote posts/replies/likes), so an author who posts daily but
 * never edits their profile stays Active.
 *
 * `authorIds` is de-duplicated up front, and the FIRST transport/offline
 * failure stops the serial loop (instead of paying a 5 s timeout per remaining
 * author). Missing/failed authors are simply absent (callers treat them as
 * Active, never dormant).
 */
export async function loadFeedProfileLastActive(
  authorIds: readonly string[],
  remoteRecords?: readonly ActivityRecordLike[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!profileRuntimeAvailable()) return out;
  const uniqueIds = [...new Set(authorIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return out;
  const nowMs = Date.now();
  let timelineActivity = new Map<string, number>();
  try {
    const state = await loadTimelineState();
    let likeRecords: ActivityRecordLike[] = [];
    try {
      const likes = await dbListTimelineLikes();
      likeRecords = likes.map((row) => ({
        authorId: row.authorId,
        created_at: row.createdAt,
        kind: 'like',
      }));
    } catch {
      likeRecords = [];
    }
    timelineActivity = deriveLastActivityFromRecords(
      [
        ...state.posts.map((post) => ({
          authorId: post.authorId,
          created_at: post.createdAt,
          kind: post.parentId ? 'reply' : 'post',
        })),
        ...state.comments.map((comment) => ({
          authorId: comment.authorId,
          created_at: comment.createdAt,
          kind: 'reply',
        })),
        ...likeRecords,
        ...(remoteRecords ?? []),
      ],
      nowMs,
    );
  } catch {
    // Timeline activity unavailable: fall back to the profile clock alone.
    timelineActivity = new Map();
  }
  for (const authorId of uniqueIds) {
    if (out.has(authorId)) continue;
    const instanceId = await freenetProfileContractId(authorId);
    if (instanceId === null) continue;
    const read = await profileClient().getState(instanceId, authorId);
    if (!read.ok) {
      if (read.reason !== 'invalid') {
        // Transport/offline failure: stop instead of waiting on the serial
        // 5 s timeout for every remaining author.
        break;
      }
      continue;
    }
    const profile =
      read.state === null ? null : parseFreenetProfileState(read.state);
    // Unknown profile stays absent → fail-open (Active, never hidden).
    if (profile === null) continue;
    const lastActive = profileLastActiveAt(profile, timelineActivity.get(authorId));
    if (lastActive !== null) out.set(authorId, lastActive);
  }
  return out;
}

export interface FeedProfileAvatars {
  /**
   * authorId → `blob:` URL for every requested author whose state is KNOWN:
   * a URL when the author shares a displayable picture, `null` when they share
   * none (so the caller can drop a URL that was just revoked).
   */
  urls: Map<string, string | null>;
  /**
   * Whether the cache read itself failed, as opposed to completing and finding
   * no avatar. The difference decides whether the caller retries: a FAILED read
   * must be retried (the database may still be opening), while an author who
   * simply shares no picture is a final answer — retrying would mean one IPC
   * per notification for every such author, forever.
   */
  failed: boolean;
}

/**
 * Load the cached avatars for a set of authors (docs §10.7 ③).
 *
 * Three properties matter here:
 * - **No GET.** The bytes come from the SQLite cache (`freenet_profiles.avatar`,
 *   written when the profile was fetched), so a relaunch shows avatars without
 *   touching the network.
 * - **Fail-closed.** An avatar whose decoded size exceeds 64 KiB, or whose MIME
 *   is not an accepted raster type, is refused by `decodeSharedAvatar`; the
 *   author then keeps the default picture, the same state as an unfetched
 *   profile.
 * - **Cheap on repeat.** Authors already read in this session are answered from
 *   the in-memory cache with no IPC at all; the returned map is the current
 *   state of every requested author, so the caller can merge it blindly.
 *
 * Returns the current state even when nothing was read: a version rise detected
 * by the profile path ([`invalidateFeedProfileAvatars`] / `storeProfile`) has
 * already put the new bytes in `avatarUrls`, and this is how the feed learns
 * about it.
 */
export async function loadFeedProfileAvatars(
  authorIds: readonly string[],
): Promise<FeedProfileAvatars> {
  const resolved: FeedProfileAvatars = { urls: new Map(), failed: false };
  if (!profileRuntimeAvailable() || !isTauri()) return resolved;
  const known = [...new Set(authorIds.filter((id) => id.length > 0))];
  if (known.length === 0) return resolved;
  const pending = known.filter((id) => !avatarAttempted.has(id));
  if (pending.length > 0) {
    try {
      const rows = await dbGetFreenetProfileAvatars(pending);
      applyCachedAvatars(avatarUrls, rows);
      // Only a COMPLETED read marks the authors: a rejected command (a missing
      // ACL entry in the database plugin) must be retried, otherwise every
      // author stays on the default picture for the whole session.
      for (const authorId of pending) avatarAttempted.add(authorId);
    } catch (error) {
      // Best effort: no avatar is an ordinary state, but the failure IS traced
      // because a rejected command is otherwise indistinguishable from "this
      // author shares no picture".
      resolved.failed = true;
      trace('profile', 'freenet_avatar_cache_read_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const authorId of known) {
    if (avatarAttempted.has(authorId)) resolved.urls.set(authorId, avatarUrls.get(authorId));
  }
  return resolved;
}

/**
 * Forget the cached avatar of these authors so the next read re-fetches it.
 *
 * The URL is revoked here (its bytes are still alive until it is), and the
 * "already read" mark is dropped. Called when a profile **version rise** makes
 * the cached bytes stale — see `storeProfile`.
 */
export function invalidateFeedProfileAvatars(authorIds: readonly string[]): void {
  for (const authorId of authorIds) {
    avatarUrls.delete(authorId);
    avatarAttempted.delete(authorId);
  }
}

/** The cached shared avatar for `authorId` as a data URL, or `null`. */
async function sharedAvatarDataUrlFor(authorId: string): Promise<string | null> {
  const rows = await dbGetFreenetProfileAvatars([authorId]);
  const row = rows[0];
  if (row === undefined) return null;
  if (decodeSharedAvatar(row.avatarBase64, row.avatarMime) === null) return null;
  return avatarDataUrl(row.avatarMime.trim().toLowerCase(), row.avatarBase64);
}

/**
 * The avatar this identity has already PUBLISHED, as a data URL (review Q1).
 *
 * Used by the profile editor when a re-encode fails: publishing an empty avatar
 * would delete the old picture everywhere (the contract is last-write-wins), so
 * the editor republishes this value instead. The source is the cache row our own
 * publish wrote — one IPC, and only on the failure path.
 */
/** Result of reading this identity's previously shared avatar. */
export type OwnSharedAvatarRead =
  | { ok: true; avatar: string | null }
  | { ok: false };

/**
 * Read the avatar this identity already published, distinguishing "no avatar"
 * (`ok: true, avatar: null`) from a failed read (`ok: false`). The dirty retry
 * must abort on a failed read instead of publishing an empty avatar.
 */
async function readOwnSharedAvatarResult(): Promise<OwnSharedAvatarRead> {
  if (!profileRuntimeAvailable() || !isTauri()) return { ok: true, avatar: null };
  try {
    const status = await fetchFreenetIdentityStatus();
    if (status === null || status.authorId === null) return { ok: true, avatar: null };
    return { ok: true, avatar: await sharedAvatarDataUrlFor(status.authorId) };
  } catch (error) {
    trace('profile', 'freenet_avatar_previous_read_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false };
  }
}

export async function readOwnSharedAvatar(): Promise<string | null> {
  const result = await readOwnSharedAvatarResult();
  return result.ok ? result.avatar : null;
}

/* ------------------------------------------------------------------------ */
/* Account profile → local profile cache (hydration)                        */
/* ------------------------------------------------------------------------ */

/** Account profile snapshot resolved for hydration (display + account fields). */
export interface OwnProfileDisplay extends ProfileDisplay {
  /**
   * Account bio. Omitted when it could not be read (fail-soft: an unknown bio
   * must never overwrite the local one with an empty string).
   */
  bio?: string;
  /**
   * Whether the contract shares an avatar. `false` means the contract holds
   * `avatar: null` (nothing shared), so a stale local picture must be reset;
   * omitted when the cache could not be read (fail-soft: never reset on an
   * unknown state).
   */
  hasAvatar?: boolean;
  /** Epoch ms when the cached account row was fetched (avatar-reset fresh check). */
  fetchedAt?: number;
}

/** The account profile fields a hydration pass applies in one write. */
export interface HydratedProfileUpdate {
  name: string;
  username: string;
  /** Account bio; omitted when unknown (keeps the local bio). */
  bio?: string;
  /** Account avatar (or bundled reset); omitted when unchanged. */
  avatar?: string;
}

/** Ports for [`hydrateOwnLocalProfile`], injected so the rule is testable. */
export interface OwnProfileHydrationDeps {
  /** Own Freenet identity id, or `null` when unavailable. */
  readOwnAuthorId: () => Promise<string | null>;
  /** Own published profile display + account fields (cache-first, GET when missing/stale). */
  resolveOwnDisplay: (authorId: string) => Promise<OwnProfileDisplay | null>;
  /** Own published avatar as a local data URL, or `null` when none. */
  resolveOwnAvatar: (authorId: string) => Promise<string | null>;
  /**
   * Apply the account display/bio/avatar to the local cache in ONE write.
   * Separate writes could be reordered (fire-and-forget SQLite upserts) and
   * leave SQLite and localStorage disagreeing.
   */
  applyHydratedProfile: (update: HydratedProfileUpdate) => void;
  /** Whether this device has unpublished local edits that hydration must keep. */
  hasUnpublishedLocalEdits: () => boolean;
  /** Whether the local avatar may be reset to the bundled default right now. */
  shouldResetAvatar: () => boolean;
  /** Epoch ms of the last local avatar edit/publish (`0` when none). */
  localAvatarEditedAt: () => number;
  /** The bundled default avatar to reset to (the account shares none). */
  bundledAvatar: () => string;
  trace?: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * Mirror the ACCOUNT profile (Freenet) into the local profile cache.
 *
 * The account is the source of truth: on unlock/restore the local values are
 * replaced by the account's `display_name` / `@username` / bio / avatar, even
 * when the local cache holds a legacy random name or an older value. Fail-soft:
 * when the account profile cannot be resolved nothing is touched and `false`
 * is returned (the caller keeps its current local cache / signed-handle
 * display).
 *
 * UNPUBLISHED LOCAL EDITS WIN: an offline save that could not reach the
 * contract must not be rolled back to an older cache-first account value, so
 * hydration skips entirely while local edits are pending publication.
 */
export async function hydrateOwnLocalProfile(
  deps: OwnProfileHydrationDeps,
): Promise<boolean> {
  const authorId = await deps.readOwnAuthorId();
  if (authorId === null) return false;
  if (deps.hasUnpublishedLocalEdits()) {
    deps.trace?.('freenet_profile_hydration_skipped_unpublished', { authorId });
    return false;
  }
  const display = await deps.resolveOwnDisplay(authorId);
  if (display === null) return false;
  // Shared with the person bundle apply: placeholder names and `@handle` copies
  // fall back to the username, so no account path can save them.
  const { name, username } = accountProfileName(display.name, display.handle);
  if (name.length === 0 && username.length === 0) return false;
  // ONE rule for both branches: the account avatar (shared or null) is applied
  // only when the account cache row is newer than the last local avatar edit.
  // While a local edit is newer (e.g. a save whose re-encode failed, so it
  // stays unpublished and dirty), the avatar is omitted from the update so the
  // account's older picture cannot overwrite the user's local photo.
  const avatarFresh = accountAvatarSupersedesLocal(
    display.fetchedAt,
    deps.localAvatarEditedAt(),
  );
  let resolvedAvatar: string | null = null;
  if (avatarFresh && display.hasAvatar !== false) {
    resolvedAvatar = await deps.resolveOwnAvatar(authorId);
  }
  const avatar = chooseAccountAvatar({
    hasAvatarNone: display.hasAvatar === false,
    resolvedAvatar,
    accountFetchedAt: display.fetchedAt,
    localAvatarEditedAtMs: deps.localAvatarEditedAt(),
    shouldResetAvatar: deps.shouldResetAvatar(),
    bundledAvatar: deps.bundledAvatar(),
  });
  // Re-check after the awaits: a local edit may have landed while the profile
  // / avatar was being resolved. The SSOT write also guards this, but aborting
  // here keeps the trace honest.
  if (deps.hasUnpublishedLocalEdits()) {
    deps.trace?.('freenet_profile_hydration_skipped_unpublished', { authorId });
    return false;
  }
  deps.applyHydratedProfile({
    name,
    username,
    // Bio is mirrored too: without it a device with an empty local bio would
    // publish that empty bio back and wipe the account's bio on the next save.
    ...(typeof display.bio === 'string' ? { bio: display.bio } : {}),
    ...(avatar !== undefined ? { avatar } : {}),
  });
  deps.trace?.('freenet_profile_local_hydrated', { authorId });
  return true;
}

/**
 * The account fields hydration needs beyond the display pair: the cached bio,
 * whether the contract shares an avatar, and when the cache row was fetched.
 * All are `undefined` when the cache could not be read, so hydration fails soft
 * instead of wiping local values on a transient read failure.
 */
async function readOwnAccountFields(
  authorId: string,
): Promise<{ bio?: string; hasAvatar?: boolean; fetchedAt?: number }> {
  if (!isTauri()) return {};
  try {
    const rows = await dbGetFreenetProfiles([authorId]);
    const row = rows[0];
    if (row === undefined) return {};
    const avatarRows = await dbGetFreenetProfileAvatars([authorId]);
    return { bio: row.bio, hasAvatar: avatarRows.length > 0, fetchedAt: row.fetchedAt };
  } catch (error) {
    trace('profile', 'freenet_profile_account_fields_read_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * Re-encode the local avatar into the contract's 64 KiB budget and publish the
 * local profile to the profile contract. A failed re-encode or unreadable
 * previous avatar aborts instead of wiping the shared picture; never throws.
 * Returns whether the publish landed.
 */
export async function publishLocalProfileSafely(): Promise<boolean> {
  const profile = readLocalProfile();
  let shared: AvatarShareResult;
  try {
    shared = await shareLocalAvatar(profile.avatar);
  } catch {
    return false;
  }
  if (shared.kind === 'failed') return false;
  let publicAvatar = '';
  if (shared.kind === 'shared') {
    publicAvatar = shared.dataUrl;
  } else {
    const previous = await readOwnSharedAvatarResult();
    if (!previous.ok) return false;
    // Keep the already shared account picture instead of publishing an empty
    // avatar (that would delete it everywhere).
    publicAvatar = previous.avatar ?? '';
  }
  const outcome = await publishLocalProfileToFreenet(profile, publicAvatar);
  return outcome === 'published';
}

/** How long the startup dirty-profile publish retry waits before giving up. */
const DIRTY_PUBLISH_RETRY_TIMEOUT_MS = 2500;

let dirtyPublishRetry: Promise<boolean> | null = null;

/**
 * Retry publishing unpublished local edits once (startup / Home mount).
 *
 * Fail-soft and time-boxed: an offline device keeps its local edits and the
 * dirty marker, so the next launch tries once again instead of hydrating them
 * away. A failed avatar re-encode aborts the retry (publishing without the
 * picture could wipe the account's shared avatar).
 */
async function retryUnpublishedLocalProfile(): Promise<boolean> {
  if (dirtyPublishRetry !== null) return dirtyPublishRetry;
  const attempt = (async () => {
    try {
      // A hanging IPC must not block startup indefinitely.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          publishLocalProfileSafely(),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), DIRTY_PUBLISH_RETRY_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch {
      return false;
    }
  })();
  dirtyPublishRetry = attempt;
  try {
    return await attempt;
  } finally {
    if (dirtyPublishRetry === attempt) dirtyPublishRetry = null;
  }
}

/**
 * Serialized queue for account-profile applies (profile-contract hydration and
 * the person bundle sync). Both write the same local profile, so they must not
 * interleave: the later of the two (in the person box's favour) wins
 * deterministically instead of "whichever finished last".
 */
let profileSyncQueue: Promise<unknown> = Promise.resolve();

export function serializeProfileSync<T>(run: () => Promise<T>): Promise<T> {
  const step = profileSyncQueue.then(run);
  profileSyncQueue = step.then(
    () => undefined,
    () => undefined,
  );
  return step;
}

/**
 * Unlock/restore hydration entry point: fetch this identity's account profile
 * (cache-first) and reflect it into the local profile cache.
 *
 * `authorId` may be passed when the caller already resolved the identity
 * status, saving one IPC round trip. Never throws (fail-soft).
 */
export function hydrateLocalProfileFromFreenet(
  authorId?: string | null,
): Promise<boolean> {
  return serializeProfileSync(() => hydrateLocalProfileFromFreenetNow(authorId));
}

async function hydrateLocalProfileFromFreenetNow(
  authorId?: string | null,
): Promise<boolean> {
  if (!profileRuntimeAvailable() || !isTauri()) return false;
  try {
    const resolvedAuthorId =
      authorId !== undefined
        ? authorId
        : ((await fetchFreenetIdentityStatus())?.authorId ?? null);
    // One-time migration of the retired device-local handle pin
    // (`entei.freenet.identity-handle.v1`): the old build kept the real handle
    // there while the local profile cache held a legacy derived slug. Adopt it
    // into the cache (and delete the old key) before anything reads the cache.
    const migratedHandle = migrateLegacyIdentityHandlePin(resolvedAuthorId);
    if (migratedHandle !== null) {
      trace('profile', 'freenet_profile_legacy_handle_migrated', {
        authorId: resolvedAuthorId,
      });
    }
    // Profile-contract rotation auto-migration: when the current contract holds
    // no profile, carry the newest valid retired-generation profile forward to
    // the current contract (idempotent, marker on success only).
    if (resolvedAuthorId !== null) {
      await ensureOwnProfileMigratedFromRetired(resolvedAuthorId);
    }
    // Unpublished local edits win over a cache-first account value: try to
    // publish them once instead of rolling them back.
    if (hasUnpublishedLocalProfileChanges()) {
      const published = await retryUnpublishedLocalProfile();
      if (!published) {
        trace('profile', 'freenet_profile_hydration_skipped_unpublished', {
          authorId: resolvedAuthorId,
        });
        return false;
      }
    } else if (resolvedAuthorId !== null) {
      // No local edits pending: make sure an EMPTY current profile contract
      // still gets this device's valid local profile published.
      await ensureOwnProfilePublishedWhenCurrentEmpty(resolvedAuthorId);
    }
    const resolvedDisplayRef: { current: OwnProfileDisplay | null } = {
      current: null,
    };
    const hydrated = await hydrateOwnLocalProfile({
      readOwnAuthorId: async () => resolvedAuthorId,
      resolveOwnDisplay: async (id) => {
        const display = (await loadFeedProfiles([id])).get(id) ?? null;
        if (display === null) return null;
        const resolved = { ...display, ...(await readOwnAccountFields(id)) };
        resolvedDisplayRef.current = resolved;
        return resolved;
      },
      resolveOwnAvatar: async (id) => {
        try {
          return await sharedAvatarDataUrlFor(id);
        } catch {
          // Best effort: a failed avatar cache read leaves the local avatar as
          // it is (the avatar state is treated as unknown, never as "none").
          return null;
        }
      },
      applyHydratedProfile: (update) => {
        applyHydratedLocalProfile(update);
      },
      hasUnpublishedLocalEdits: hasUnpublishedLocalProfileChanges,
      shouldResetAvatar: () => !isBundledProfileAvatar(readLocalProfile().avatar),
      localAvatarEditedAt,
      bundledAvatar: () => createInitialProfile().avatar,
      trace: (event, data) => trace('profile', event, data ?? {}),
    });
    // A migrated legacy pin handle must survive hydration when the profile
    // contract holds no REAL handle (empty or a legacy display-name-derived
    // slug): hydration would otherwise overwrite it with that derived value.
    if (migratedHandle !== null) {
      const resolved = resolvedDisplayRef.current;
      const account =
        resolved === null
          ? null
          : accountProfileName(resolved.name, resolved.handle);
      const contractHasRealHandle =
        account !== null &&
        account.username.length > 0 &&
        !isLegacyDerivedUsername(account.name, account.username);
      if (
        !contractHasRealHandle &&
        readLocalProfile().username !== migratedHandle &&
        syncLocalProfileUsername(migratedHandle) !== null
      ) {
        trace('profile', 'freenet_profile_legacy_handle_kept', {
          authorId: resolvedAuthorId,
        });
      }
    }
    // The profile contract carries no handle: a legacy display-name-derived
    // local username is not a handle and must not stay the displayed/published
    // one — fall back to the automatic profile ID.
    if (!hydrated && replaceLegacyDerivedUsername() !== null) {
      trace('profile', 'freenet_profile_legacy_username_replaced', {
        authorId: resolvedAuthorId,
      });
    }
    return hydrated;
  } catch {
    return false;
  }
}

/** Read one profile's cached version, for the `version + 1` of a publish. */
async function cachedVersion(authorId: string): Promise<number | null> {
  const cached = await readCachedProfiles([authorId]);
  return cached.get(authorId)?.version ?? null;
}

/**
 * Hook invoked after a profile publish succeeds. `person-bundle-runtime`
 * registers it at import time to mirror the whole person box (covers every
 * profile publish path, including the dirty-profile startup retry).
 */
let profilePublishedHook: (() => void) | null = null;

export function setProfilePublishedHook(hook: (() => void) | null): void {
  profilePublishedHook = hook;
}

/**
 * One publish at a time: the version read, the signing and the send are a single
 * critical section.
 *
 * Without it, two saves in a row both read version N and both sign N+1 — the
 * contract rejects the second (strict monotonicity) while `publishProfile` would
 * still have reported success, so the UI would claim a publish that never landed.
 */
let publishQueue: Promise<unknown> = Promise.resolve();

/**
 * Sign and publish this device's profile after a local save.
 *
 * `publicAvatar` is the local avatar ALREADY re-encoded into the contract's
 * 64 KiB budget (`freenet-avatar.ts` → `shareLocalAvatar`). The local profile
 * keeps its own 200 KiB / 256 px image: this argument only changes what goes on
 * the wire, so a failed re-encode never costs the user their local picture.
 *
 * Called from the profile editor; returns the outcome so a caller (or a test)
 * can tell "published" from the silent skips. Never throws.
 */
export function publishLocalProfileToFreenet(
  profile: {
    name: string;
    /** Stored handle slug without `@`; falls back to the automatic profile ID. */
    username?: string;
    bio: string;
    avatar: string;
  },
  publicAvatar?: string,
): Promise<PublishOwnProfileOutcome> {
  // Extend the avatar-reset grace window: this device just published its own
  // picture, so a hydration that still reads an older null-avatar state must
  // not reset it before the update propagates.
  if (!isBundledProfileAvatar(profile.avatar)) markLocalAvatarEdited();
  const run = publishQueue
    .then(() => publishProfileNow(profile, publicAvatar))
    .then((outcome) => {
      if (outcome === 'published') {
        // The local profile now equals the published account profile: clear the
        // unpublished marker and tell the feed to re-resolve its own display
        // (the cache row was just updated by `storeProfile`).
        markLocalProfileSynced(profile);
        notifyProfileChanged();
        // Mirror the whole person box after a successful profile publish
        // (docs §10.16: the box is the source of truth, the profile contract
        // stays as a mirror). Registered by `person-bundle-runtime` so this
        // module stays free of a dependency on it (the box runtime imports this
        // one for profile-sync serialization).
        profilePublishedHook?.();
      }
      return outcome;
    });
  publishQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * The handle a local save publishes with: the profile contract's cached handle
 * wins; otherwise the pure `resolvePublishHandle` rule (a legacy derived local
 * username is replaced by the automatic profile ID).
 */
async function publishHandleFor(profile: {
  name: string;
  username?: string;
}): Promise<string> {
  let contractHandle: string | null = null;
  try {
    const authorId = (await fetchFreenetIdentityStatus())?.authorId ?? null;
    if (authorId !== null) {
      const cached = (await readCachedProfiles([authorId])).get(authorId);
      contractHandle = cached?.handle ?? null;
      if (contractHandle === null) {
        // No cached row: read the live profile contract so a legacy derived
        // local username can still fall back to the real contract handle.
        const instanceId = await freenetProfileContractId(authorId);
        if (instanceId !== null) {
          contractHandle =
            (await profileClient().getProfile(instanceId, authorId))?.handle ?? null;
        }
      }
    }
  } catch {
    contractHandle = null;
  }
  return resolvePublishHandle(
    profile.name,
    profile.username ?? '',
    contractHandle,
    deriveAutoProfileUsername(),
  );
}

async function publishProfileNow(
  profile: {
    name: string;
    username?: string;
    bio: string;
    avatar: string;
  },
  publicAvatar?: string,
): Promise<PublishOwnProfileOutcome> {
  // One GET per publish attempt: version / previous updated_at both come from
  // the same contract state read (strictly validated with the author id).
  let authorIdForPublish: string | null = null;
  let currentProfilePromise: Promise<FreenetProfile | null> | null = null;
  const readCurrentProfile = (instanceId: string): Promise<FreenetProfile | null> => {
    if (currentProfilePromise === null) {
      currentProfilePromise = profileClient().getProfile(
        instanceId,
        authorIdForPublish ?? undefined,
      );
    }
    return currentProfilePromise;
  };
  return publishOwnProfile(
    {
      name: profile.name,
      bio: profile.bio,
      // An empty string means "publish without a picture": `publicAvatarPayload`
      // then yields no bytes instead of shipping something over the cap.
      avatar: publicAvatar ?? profile.avatar,
      handle: await publishHandleFor(profile),
    },
    {
      fetchStatus: async () => {
        const status = await fetchFreenetIdentityStatus();
        authorIdForPublish = status?.authorId ?? null;
        return status;
      },
      signProfile: async (input, expectedAuthorId) => {
        // Traced: the profile fields are public by definition, and the trace
        // journal clips every string to 300 chars (so an 87 KB avatar base64
        // cannot bloat the log). The seed never leaves Rust.
        if (
          typeof expectedAuthorId === 'string' &&
          expectedAuthorId.length > 0
        ) {
          try {
            const raw = await tracedInvoke('freenet_profile_publish', {
              ...input,
              expectedAuthorId,
            });
            return parseFreenetProfile(raw);
          } catch (error) {
            // Only an older command that does not accept the argument falls
            // back to the legacy call; a genuine refusal stays a failure.
            if (!isUnknownExpectedAuthorArg(error)) return null;
          }
        }
        try {
          const raw = await tracedInvoke('freenet_profile_publish', input);
          return parseFreenetProfile(raw);
        } catch {
          return null;
        }
      },
      contractIdFor: freenetProfileContractId,
      readContractVersion: async (instanceId) => {
        // The contract is the authority on the next version; a cache that lost
        // its row must not pin this identity back to version 1.
        const current = await readCurrentProfile(instanceId);
        return current?.version ?? null;
      },
      readContractUpdatedAt: async (instanceId) => {
        const current = await readCurrentProfile(instanceId);
        return current?.updated_at ?? null;
      },
      publish: (instanceId, signed, authorId) =>
        profileClient().publishProfile(instanceId, signed, authorId),
      cachedVersion,
      storeProfile: (row, signed) => storeProfile(row, signed),
      trace: (event, data) => trace('profile', event, data ?? {}),
    },
  );
}
