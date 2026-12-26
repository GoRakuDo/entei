/**
 * Freenet person bundle — runtime wiring (IPC + local stores + WS client).
 * ---------------------------------------------------------------------------
 * `person-bundle.ts` holds the pure rules and flows; this module supplies the
 * real ports:
 * - instance id from Rust (`freenet_person_instance_id`) — the derivation
 *   needs the embedded WASM's code hash, which JS cannot compute;
 * - signed state from Rust (`freenet_person_sign_bundle`) — JS never signs;
 * - the bundle's posts[] source is the local record of wire posts this device
 *   signed (local timeline rows do not persist the wire `sig`/`pubkey`);
 * - version high-water mark and own signed posts live in localStorage;
 * - GET/publish go through `PersonBundleClient` (shared serialized transport).
 *
 * Everything is fail-soft: no node, a locked identity or a failed GET is traced
 * and never throws into the feed or the profile editor.
 * ---------------------------------------------------------------------------
 */

import { trace, tracedInvoke } from '@/features/trace/trace-logger';
import { isTauri } from '@/features/player/tauri-bridge';
import {
  exportFreenetIdentityBackup,
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
} from './freenet-identity';
import { readIdentityHandle, updateIdentityHandle } from './freenet-identity-handle';
import { readDiscordUserId } from '@/features/onboarding/discord-user-id';
import {
  applyHydratedLocalProfile,
  hasUnpublishedLocalProfileChanges,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { deriveHandle, loadTimelineState } from './timeline-store';
import {
  parseSignedFreenetPost,
  type FreenetPost,
} from './freenet-timeline';
import { publicAvatarPayload } from './freenet-profile';
import {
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

/** `freenet_person_sign_bundle` — Rust signs, JS only forwards the fields. */
async function signPersonBundle(
  input: PersonBundleSignInput,
): Promise<ReturnType<typeof parsePersonBundle>> {
  try {
    const raw = await tracedInvoke(
      'freenet_person_sign_bundle',
      input as unknown as Record<string, unknown>,
    );
    return parsePersonBundle(raw);
  } catch {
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
    const next = mergeOwnSignedPosts(readOwnSignedPosts(), [post]);
    localStorage.setItem(OWN_SIGNED_POSTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the box simply misses this post until it echoes.
  }
}

/* ------------------------------------------------------------------------ */
/* Local snapshot                                                           */
/* ------------------------------------------------------------------------ */

async function collectLocalBundleSnapshot(
  authorId: string,
  overrides?: { likedPostIds?: readonly string[] },
): Promise<PersonBundleLocalSnapshot> {
  const profile = readLocalProfile();
  const handle = readIdentityHandle(authorId) ?? deriveHandle(profile.name);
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
    try {
      likedPostIds = (await loadTimelineState()).likedIds;
    } catch {
      likedPostIds = [];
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

/* ------------------------------------------------------------------------ */
/* GET + reflect flow                                                       */
/* ------------------------------------------------------------------------ */

/**
 * GET this identity's person box and reflect it locally: profile → local
 * hydration (unpublished local edits win), likes → LikeSet, posts → the
 * caller's remote feed. Returns `null` when there is nothing to apply (no
 * identity, locked, offline, unpublished, invalid). Never throws.
 *
 * `authorId` may be passed when the caller already resolved the identity status.
 */
export async function syncOwnPersonBundle(
  authorId?: string | null,
): Promise<PersonBundleApplyResult | null> {
  if (!personBundleRuntimeAvailable() || !isTauri()) return null;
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
    return applyOwnPersonBundle(result.bundle, result.authorId, {
      hasUnpublishedLocalEdits: hasUnpublishedLocalProfileChanges,
      applyProfile: (update) => {
        applyHydratedLocalProfile(update);
      },
      updatePinnedHandle: (id, handle) => {
        updateIdentityHandle(id, handle);
      },
      trace: (event, data) => trace('profile', event, data ?? {}),
    });
  } catch (error) {
    trace('profile', 'person_bundle_sync_unexpected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
