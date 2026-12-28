/**
 * Freenet person bundle — runtime wiring (IPC + local stores + WS client).
 * ---------------------------------------------------------------------------
 * `person-bundle.ts` holds the pure rules and flows; this module supplies the
 * real ports:
 * - instance id from Rust (`freenet_person_instance_id`) — the derivation
 *   needs the embedded WASM's code hash, which JS cannot compute;
 * - signed state from Rust (`freenet_person_sign_bundle`) — JS never signs.
 *   Called through the raw `invoke`: the arguments carry the encrypted identity
 *   backup blob and avatar bytes, which must not land in the trace journal;
 * - the bundle's posts[] source is the local record of wire posts this device
 *   signed (local timeline rows do not persist the wire `sig`/`pubkey`);
 * - version high-water mark, last locally published box and own signed posts
 *   live in localStorage;
 * - GET/publish go through `PersonBundleClient` (shared serialized transport).
 *
 * Everything is fail-soft: no node, a locked identity or a failed GET is traced
 * and never throws into the feed or the profile editor.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { trace, tracedInvoke } from '@/features/trace/trace-logger';
import { isTauri } from '@/features/player/tauri-bridge';
import {
  exportFreenetIdentityBackup,
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  isUnknownExpectedAuthorArg,
} from './freenet-identity';
import { readDiscordUserId } from '@/features/onboarding/discord-user-id';
import {
  readLocalProfile,
  deriveAutoProfileUsername,
} from '@/features/player/profile/profile-store';
import { loadLikedIdsFromTimelineLikes } from './timeline-store';
import {
  parseSignedFreenetPost,
  type FreenetPost,
} from './freenet-timeline';
import { publicAvatarPayload } from './freenet-profile';
import {
  serializeProfileSync,
  setProfilePublishedHook,
} from './freenet-profile-runtime';
import {
  PERSON_BUNDLE_MAX_POSTS,
  PersonBundleClient,
  applyOwnPersonBundle,
  fetchOwnPersonBundleWith,
  mergeOwnSignedPosts,
  parsePersonBundle,
  publishOwnPersonBundleWith,
  type PersonBundleApplyResult,
  type PersonBundleLocalSnapshot,
  type PersonBundlePublishOutcome,
  type PersonBundleSignInput,
  type PersonBundleState,
} from './person-bundle';

/** One client for the whole session (it reconnects on demand). */
let client: PersonBundleClient | null = null;

function bundleClient(): PersonBundleClient {
  if (client === null) client = new PersonBundleClient();
  return client;
}

/** Whether the person bundle can work in this runtime (Tauri: desktop + Android). */
export function personBundleRuntimeAvailable(): boolean {
  return identityRuntimeAvailable();
}

/** `freenet_person_instance_id` — the instance id for one identity id. */
export async function freenetPersonInstanceId(
  authorId: string,
): Promise<string | null> {
  if (!personBundleRuntimeAvailable() || authorId.length === 0) return null;
  try {
    const raw = await tracedInvoke('freenet_person_instance_id', { authorId });
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * `freenet_person_sign_bundle` — Rust signs, JS only forwards the fields.
 *
 * Raw `invoke` on purpose: the arguments carry the encrypted identity backup
 * blob and the avatar base64, which `tracedInvoke` would write to the trace
 * journal (clipped, but still a leak). Only safe, non-payload fields are traced.
 */
async function signPersonBundle(
  input: PersonBundleSignInput,
  expectedAuthorId?: string,
): Promise<PersonBundleState | null> {
  const baseArgs = input as unknown as Record<string, unknown>;
  const recordResult = (raw: unknown): PersonBundleState | null => {
    const parsed = parsePersonBundle(raw);
    trace('profile', 'person_bundle_sign', {
      ok: parsed !== null,
      bundleVersion: input.bundleVersion,
      posts: input.posts.length,
      hasAvatar: input.profile.avatar !== null,
      hasBackup: input.identityBackup !== null,
    });
    return parsed;
  };
  if (typeof expectedAuthorId === 'string' && expectedAuthorId.length > 0) {
    try {
      const raw = await invoke<unknown>('freenet_person_sign_bundle', {
        ...baseArgs,
        expectedAuthorId,
      });
      return recordResult(raw);
    } catch (error) {
      // Only an older command that does not accept the argument falls back.
      if (!isUnknownExpectedAuthorArg(error)) {
        trace('profile', 'person_bundle_sign_failed', {
          bundleVersion: input.bundleVersion,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }
  }
  try {
    const raw = await invoke<unknown>('freenet_person_sign_bundle', baseArgs);
    return recordResult(raw);
  } catch (error) {
    trace('profile', 'person_bundle_sign_failed', {
      bundleVersion: input.bundleVersion,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Version high-water mark (localStorage, fail-soft)                        */
/* ------------------------------------------------------------------------ */

export const PERSON_BUNDLE_VERSION_STORAGE_KEY =
  'entei.freenet.person-bundle-versions.v1';

function readVersionMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PERSON_BUNDLE_VERSION_STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function readLocalBundleVersion(instanceId: string): number | null {
  return readVersionMap()[instanceId] ?? null;
}

function recordLocalBundleVersion(instanceId: string, version: number): void {
  try {
    const map = readVersionMap();
    const current = map[instanceId] ?? 0;
    if (version <= current) return;
    map[instanceId] = version;
    localStorage.setItem(PERSON_BUNDLE_VERSION_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the contract GET still supplies the floor.
  }
}

/* ------------------------------------------------------------------------ */
/* Last locally published box (stale-GET guard, localStorage, fail-soft)    */
/* ------------------------------------------------------------------------ */

export const PERSON_BUNDLE_PUBLISHED_STORAGE_KEY =
  'entei.freenet.person-bundle-published.v1';

export interface LocalPublishedBundle {
  version: number;
  updatedAt: number;
}

function readPublishedMap(): Record<string, LocalPublishedBundle> {
  try {
    const raw = localStorage.getItem(PERSON_BUNDLE_PUBLISHED_STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const result: Record<string, LocalPublishedBundle> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const record = value as Record<string, unknown>;
      if (
        typeof record.version === 'number' &&
        Number.isInteger(record.version) &&
        record.version > 0 &&
        typeof record.updatedAt === 'number' &&
        Number.isFinite(record.updatedAt)
      ) {
        result[key] = { version: record.version, updatedAt: record.updatedAt };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function readLocalPublishedBundle(instanceId: string): LocalPublishedBundle | null {
  return readPublishedMap()[instanceId] ?? null;
}

function recordLocalPublishedBundle(
  instanceId: string,
  version: number,
  updatedAt: number,
): void {
  try {
    const map = readPublishedMap();
    const current = map[instanceId];
    if (
      current !== undefined &&
      (current.version > version ||
        (current.version === version && current.updatedAt >= updatedAt))
    ) {
      return;
    }
    map[instanceId] = { version, updatedAt };
    localStorage.setItem(PERSON_BUNDLE_PUBLISHED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the next GET can only be caught in-session.
  }
}

/* ------------------------------------------------------------------------ */
/* Own signed posts (the box's `posts[]` source, localStorage, fail-soft)   */
/* ------------------------------------------------------------------------ */

export const OWN_SIGNED_POSTS_STORAGE_KEY = 'entei.freenet.own-signed-posts.v1';

function readOwnSignedPosts(): FreenetPost[] {
  try {
    const raw = localStorage.getItem(OWN_SIGNED_POSTS_STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const posts: FreenetPost[] = [];
    for (const item of parsed) {
      const post = parseSignedFreenetPost(item);
      if (post !== null) posts.push(post);
    }
    return posts;
  } catch {
    return [];
  }
}

/**
 * Remember one wire post this device just signed (published or queued) so the
 * next person-box publish carries it in `posts[]`. Fail-soft, never throws.
 */
export function recordOwnSignedPost(post: FreenetPost): void {
  try {
    // Local storage copy is bounded to the contract cap (the box can never
    // carry more than MAX_POSTS); the publish flow itself refuses over-cap
    // snapshots fail-closed instead of truncating silently.
    const next = mergeOwnSignedPosts(readOwnSignedPosts(), [post]).slice(
      0,
      PERSON_BUNDLE_MAX_POSTS,
    );
    localStorage.setItem(OWN_SIGNED_POSTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the box simply misses this post until it echoes.
  }
}

/* ------------------------------------------------------------------------ */
/* Own likes (the box's `likes` source, session memory)                     */
/* ------------------------------------------------------------------------ */

/**
 * The last known own canonical liked ids (own v3 LikeSet / box likes),
 * BOUND to the identity that reported them so an identity switch never
 * reuses the previous identity's likes for the new person box.
 * Preferred over the legacy `likedIds` store when collecting the box, so a
 * profile save never overwrites the box's likes with empty/stale legacy ids.
 */
interface KnownOwnLikes {
  /** Author id these ids belong to; `null` = reported before binding. */
  authorId: string | null;
  ids: readonly string[];
}

let lastKnownOwnLikes: KnownOwnLikes | null = null;

/** Record the identity's current own liked canonical post ids (feed hook). */
export function noteOwnLikedPostIds(
  ids: readonly string[],
  authorId?: string,
): void {
  lastKnownOwnLikes = { authorId: authorId ?? null, ids: [...ids] };
}

/** Outcome of looking up the remembered own liked ids for one identity. */
export type OwnLikedIdsLookup =
  | { status: 'ok'; ids: readonly string[] }
  | { status: 'mismatch' }
  | { status: 'absent' };

/**
 * The remembered likes for this author id, distinguishing:
 * - `ok`: belongs to this identity (or was unbound and is now bound to it);
 * - `mismatch`: belonged to a DIFFERENT identity (discarded — the caller must
 *   SKIP the person-box publish instead of falling back to unscoped likes);
 * - `absent`: nothing remembered yet.
 */
export function resolveLastKnownOwnLikedPostIdsResult(
  authorId: string,
): OwnLikedIdsLookup {
  const known = lastKnownOwnLikes;
  if (known === null) return { status: 'absent' };
  if (known.authorId === null) {
    // Bind the unbound report to the first identity that asks for it.
    lastKnownOwnLikes = { authorId, ids: known.ids };
    return { status: 'ok', ids: known.ids };
  }
  if (known.authorId !== authorId) {
    // Identity switched: drop the old identity's value.
    lastKnownOwnLikes = null;
    return { status: 'mismatch' };
  }
  return { status: 'ok', ids: known.ids };
}

/**
 * The remembered likes for this author id, or `null` when the remembered
 * value belongs to another identity (discarded, never reused).
 */
export function resolveLastKnownOwnLikedPostIds(
  authorId: string,
): readonly string[] | null {
  const result = resolveLastKnownOwnLikedPostIdsResult(authorId);
  return result.status === 'ok' ? result.ids : null;
}

/* ------------------------------------------------------------------------ */
/* Local snapshot                                                           */
/* ------------------------------------------------------------------------ */

async function collectLocalBundleSnapshot(
  authorId: string,
  overrides?: { likedPostIds?: readonly string[] },
): Promise<PersonBundleLocalSnapshot | null> {
  const profile = readLocalProfile();
  // The handle mirror inside the box comes from the local profile cache, which
  // follows the profile contract (the single source of truth) — never from a
  // separate pin.
  const handle =
    profile.username.length > 0
      ? `@${profile.username}`
      : `@${deriveAutoProfileUsername()}`;
  const discordId = readDiscordUserId() ?? '';
  let identityBackup: string | null = null;
  try {
    identityBackup = await exportFreenetIdentityBackup();
  } catch {
    identityBackup = null;
  }
  const avatar = publicAvatarPayload(profile.avatar);
  let likedPostIds: readonly string[];
  if (overrides?.likedPostIds !== undefined) {
    likedPostIds = overrides.likedPostIds;
  } else {
    const known = resolveLastKnownOwnLikedPostIdsResult(authorId);
    if (known.status === 'mismatch') {
      // The remembered likes belong to ANOTHER identity: never fall back to
      // unscoped likes (they would mix accounts) — skip the publish instead.
      trace('profile', 'person_bundle_collect_identity_mismatch', {});
      return null;
    }
    if (known.status === 'ok') {
      likedPostIds = known.ids;
    } else {
      try {
        // Strictly scoped to this author id (no unscoped legacy KV merge).
        likedPostIds = await loadLikedIdsFromTimelineLikes(authorId);
      } catch {
        likedPostIds = [];
      }
    }
  }
  const posts = readOwnSignedPosts().filter((post) => post.author === authorId);
  return {
    handle,
    discordId,
    identityBackup,
    profile: {
      displayName: profile.name,
      bio: profile.bio,
      avatar: avatar.base64,
      avatarMime: avatar.mime,
    },
    likedPostIds,
    posts,
  };
}

/* ------------------------------------------------------------------------ */
/* Publish flow (own box)                                                   */
/* ------------------------------------------------------------------------ */

/** One publish at a time: the version read, signing and send are one section. */
let publishQueue: Promise<unknown> = Promise.resolve();

/**
 * Sign and publish this device's whole person box.
 *
 * Fail-soft: returns an outcome string and never throws. Called after a profile
 * save, a like publish and a post/reply publish (the existing contract
 * publishes stay as the discovery mirror).
 */
export function publishOwnPersonBundle(overrides?: {
  likedPostIds?: readonly string[];
}): Promise<PersonBundlePublishOutcome> {
  if (overrides?.likedPostIds !== undefined) {
    noteOwnLikedPostIds(overrides.likedPostIds);
  }
  const run = publishQueue.then(async (): Promise<PersonBundlePublishOutcome> => {
    if (!personBundleRuntimeAvailable() || !isTauri()) {
      return 'skipped-no-identity';
    }
    try {
      return await publishOwnPersonBundleWith({
        fetchStatus: fetchFreenetIdentityStatus,
        instanceIdFor: freenetPersonInstanceId,
        getState: (instanceId) => bundleClient().getBundleState(instanceId),
        publishState: (instanceId, payloadText) =>
          bundleClient().publishState(instanceId, payloadText),
        signBundle: signPersonBundle,
        collect: (authorId) => collectLocalBundleSnapshot(authorId, overrides),
        localVersion: readLocalBundleVersion,
        recordVersion: recordLocalBundleVersion,
        recordPublished: recordLocalPublishedBundle,
        trace: (event, data) => trace('profile', event, data ?? {}),
      });
    } catch (error) {
      trace('profile', 'person_bundle_publish_unexpected', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'publish-failed';
    }
  });
  publishQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Every successful profile publish mirrors the whole person box (the box is the
// source of truth; the profile contract stays as a mirror). Registered here so
// `freenet-profile-runtime` needs no import of this module (no cycle).
setProfilePublishedHook(() => {
  void publishOwnPersonBundle();
});

/* ------------------------------------------------------------------------ */
/* GET + reflect flow                                                       */
/* ------------------------------------------------------------------------ */

/**
 * GET this identity's person box and reflect it locally: likes → reflection-only
 * view, posts → the caller's remote feed. The bundle is NOT a profile source
 * and never writes the profile contract (the profile contract is authoritative;
 * only a local profile edit publishes it). Returns `null` when there is nothing
 * to apply (no identity, locked, offline, unpublished, invalid). Never throws.
 *
 * `authorId` may be passed when the caller already resolved the identity status.
 */
export async function syncOwnPersonBundle(
  authorId?: string | null,
): Promise<PersonBundleApplyResult | null> {
  if (!personBundleRuntimeAvailable() || !isTauri()) return null;
  return serializeProfileSync(async () => {
    try {
      const fetchStatus = async (): Promise<{
        unlocked: boolean;
        authorId: string | null;
      } | null> => {
        if (authorId !== undefined && authorId !== null && authorId.length > 0) {
          return { unlocked: true, authorId };
        }
        const status = await fetchFreenetIdentityStatus();
        return status === null
          ? null
          : { unlocked: status.unlocked, authorId: status.authorId };
      };
      const result = await fetchOwnPersonBundleWith({
        fetchStatus,
        instanceIdFor: freenetPersonInstanceId,
        getState: (instanceId) => bundleClient().getBundleState(instanceId),
        recordVersion: recordLocalBundleVersion,
        trace: (event, data) => trace('profile', event, data ?? {}),
      });
      if (result.bundle === null || result.authorId === null) return null;
      const resolvedAuthorId = result.authorId;
      const instanceId = result.instanceId;
      const applied = applyOwnPersonBundle(result.bundle, resolvedAuthorId, {
        isStaleBundle: (bundle) => {
          if (instanceId === null) return false;
          const published = readLocalPublishedBundle(instanceId);
          if (published === null) return false;
          if (bundle.bundle_version < published.version) return true;
          return (
            bundle.bundle_version === published.version &&
            bundle.updated_at < published.updatedAt
          );
        },
        trace: (event, data) => trace('profile', event, data ?? {}),
      });
      // A stale bundle returns `likes: null`; never adopt its likes either.
      if (applied.likes !== null) {
        noteOwnLikedPostIds(applied.likes.liked_post_ids, resolvedAuthorId);
      }
      return applied;
    } catch (error) {
      trace('profile', 'person_bundle_sync_unexpected', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });
}
