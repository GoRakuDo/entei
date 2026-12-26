/**
 * One-time migration of this device's local timeline posts to the current
 * timeline contract.
 * ---------------------------------------------------------------------------
 * The timeline contract is a grow-set: its state can only be unioned, never
 * edited or shrunk. When a contract version is retired (v1 → v2 because a debug
 * probe post could not be removed, v2 → v3 for replies/likes), the app starts
 * a fresh contract instance and must carry the user's own legitimate posts over.
 *
 * The local store is the source of truth for "my posts". Each local post is
 * re-signed in Rust (`signFreenetPost` → `freenet_timeline_sign_post`) for the
 * CURRENT contract version and handed to the durable publish queue, which
 * confirms it by GET. A small localStorage marker remembers which local posts
 * were already handed over for which contract id, so:
 *  - the migration runs once per (contract version, post);
 *  - rotating the contract id re-runs it for every local post;
 *  - a locked identity or a signing failure is NOT marked, so it retries on
 *    the next launch instead of silently dropping the post.
 *
 * Fail-soft like the rest of the timeline: no runtime, no identity, no local
 * posts or no storage is an ordinary outcome, never a throw.
 * ---------------------------------------------------------------------------
 */

import {
  isCanonicalPostIdHex,
  parseSignedFreenetLikeSet,
  parseSignedFreenetPost,
  type FreenetLikeSet,
  type FreenetPost,
} from './freenet-timeline';
import type { TimelineComment, TimelinePost } from './timeline-store';
import { trace } from '@/features/trace/trace-logger';

/** localStorage key holding the migration marker. */
export const FREENET_MIGRATION_KEY = 'entei.freenet.migration.v1';

/** localStorage key holding the RETIRED-contract → current-contract marker. */
export const FREENET_LEGACY_MIGRATION_KEY = 'entei.freenet.migration.legacy.v1';

/**
 * Retired timeline contract instances whose state is replayed into the current
 * shard layout when the node can still serve them (single source: pinned in
 * `timeline-shards.ts`). The vendored README keeps `E6Zh…` out of the NODE-side
 * purge list until web migration is confirmed; the WEB replay list includes it
 * (and every retired key rotation) so its records are read once and replayed.
 */
import { FREENET_RETIRED_TIMELINE_CONTRACT_IDS } from './timeline-shards';
export { FREENET_RETIRED_TIMELINE_CONTRACT_IDS };

/** Which local posts were already handed to the publish queue, per contract. */
export interface FreenetMigrationMarker {
  contractId: string;
  postIds: string[];
}

/** Persistence port for the migration marker (injectable for tests). */
export interface FreenetMigrationStore {
  read(): FreenetMigrationMarker | null;
  write(marker: FreenetMigrationMarker): void;
}

/** Minimal storage face so tests do not need DOM globals. */
export interface MigrationKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function createLocalStorageMigrationStore(
  storage?: MigrationKeyValueStorage | null,
  storageKey: string = FREENET_MIGRATION_KEY,
): FreenetMigrationStore | null {
  const resolved =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (resolved === null) return null;
  return {
    read() {
      try {
        const raw = resolved.getItem(storageKey);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (
          typeof parsed.contractId !== 'string' ||
          !Array.isArray(parsed.postIds)
        ) {
          return null;
        }
        const postIds = parsed.postIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        );
        return { contractId: parsed.contractId, postIds };
      } catch {
        return null;
      }
    },
    write(marker) {
      try {
        resolved.setItem(storageKey, JSON.stringify(marker));
      } catch {
        // Storage unavailable/full: the marker is lost and the next launch
        // retries (publishing the same signed post twice is idempotent).
      }
    },
  };
}

/** Inputs the migration needs, injected so the flow stays testable. */
export interface MigrateLocalPostsDeps {
  /** Contract instance id of the CURRENT version. */
  contractId: string;
  /** Local user posts (seeds excluded by the caller). */
  readLocalPosts: () => Promise<readonly TimelinePost[]>;
  /**
   * Local replies (parent-carrying comments). Re-signing them needs the
   * parent's canonical id, so only replies whose parent resolves are migrated.
   */
  readLocalReplies?: () => Promise<readonly TimelineComment[]>;
  /** Local-id → canonical-post-id map used to resolve a reply's parent. */
  canonicalIds?: Readonly<Record<string, string>>;
  /** Optional resolver (takes precedence over `canonicalIds`). */
  resolveCanonicalId?: (
    localId: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** `freenet_identity_status`; `null` when unavailable. */
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  /** `signFreenetPost` — Rust signs for the current contract version. */
  signPost: (input: {
    created_at: number;
    handle: string;
    message: string;
    parent?: string | null;
    authorId: string | null;
    expectedAuthorId?: string;
  }) => Promise<FreenetPost | null>;
  /** The timeline client's durable publish queue. */
  publishPost: (post: FreenetPost) => Promise<boolean>;
  markerStore: FreenetMigrationStore | null;
}

/** One thing to re-sign (a post or a reply with a resolved canonical parent). */
interface MigrationItem {
  /** Marker id (`post.id`, or `reply:<comment.id>` for replies). */
  id: string;
  createdAt: number;
  handle: string;
  message: string;
  parent: string | null;
}

async function canonicalOrNull(
  parentId: string,
  deps: MigrateLocalPostsDeps,
): Promise<string | null> {
  const id = parentId.trim();
  if (id.length === 0) return null;
  if (isCanonicalPostIdHex(id)) return id;
  const fromMap = deps.canonicalIds?.[id];
  if (fromMap !== undefined && isCanonicalPostIdHex(fromMap)) {
    return fromMap;
  }
  if (deps.resolveCanonicalId === undefined) return null;
  const resolved = await deps.resolveCanonicalId(id);
  return typeof resolved === 'string' && isCanonicalPostIdHex(resolved)
    ? resolved
    : null;
}

export interface MigrateLocalPostsResult {
  /** Local posts handed to the publish queue in this run. */
  migrated: number;
  /** Posts that could not be signed (identity locked or signer failed). */
  failed: number;
  /** Posts already migrated for this contract, or no post to migrate. */
  skipped: number;
}

/**
 * Re-sign and publish every local post not yet migrated to `contractId`.
 * Never throws; each post is marked only after it was handed to the queue.
 */
export async function migrateLocalPostsToContract(
  deps: MigrateLocalPostsDeps,
): Promise<MigrateLocalPostsResult> {
  const result: MigrateLocalPostsResult = { migrated: 0, failed: 0, skipped: 0 };
  try {
    let posts: readonly TimelinePost[];
    try {
      posts = await deps.readLocalPosts();
    } catch (error) {
      trace('home', 'freenet_migrate_read_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return result;
    }
    let replies: readonly TimelineComment[] = [];
    if (deps.readLocalReplies !== undefined) {
      try {
        replies = await deps.readLocalReplies();
      } catch {
        replies = [];
      }
    }
    if (posts.length === 0 && replies.length === 0) return result;

    const stored = deps.markerStore?.read() ?? null;
    const already =
      stored !== null && stored.contractId === deps.contractId
        ? new Set(stored.postIds)
        : new Set<string>();

    const items: MigrationItem[] = [];
    for (const post of posts) {
      if (already.has(post.id)) {
        result.skipped += 1;
        continue;
      }
      const body = post.message.trim();
      if (body.length === 0) {
        result.skipped += 1;
        continue;
      }
      let parent: string | null = null;
      if (post.parentId !== undefined && post.parentId.length > 0) {
        parent = await canonicalOrNull(post.parentId, deps);
        // A reply whose parent canonical id cannot be resolved is skipped
        // (never migrated with a wrong parent), not treated as a failure.
        if (parent === null) {
          result.skipped += 1;
          continue;
        }
      }
      items.push({
        id: post.id,
        createdAt: post.createdAt,
        handle: post.authorHandle,
        message: post.message,
        parent,
      });
    }
    for (const reply of replies) {
      const id = `reply:${reply.id}`;
      if (already.has(id)) {
        result.skipped += 1;
        continue;
      }
      const body = reply.text.trim();
      if (body.length === 0) continue;
      const parent = await canonicalOrNull(reply.postId, deps);
      if (parent === null) {
        // Parent canonical id unknown: leave it in the local store for a later
        // run rather than dropping the reply or signing a wrong parent.
        result.skipped += 1;
        continue;
      }
      items.push({
        id,
        createdAt: reply.createdAt,
        handle: reply.author.handle,
        message: reply.text,
        parent,
      });
    }

    const pending = items;
    if (pending.length === 0) {
      return result;
    }

    const status = await deps.fetchStatus();
    if (status === null || !status.unlocked) {
      // Nothing signed, nothing marked: the next launch retries.
      result.skipped += pending.length;
      trace('home', 'freenet_migrate_skipped', { reason: 'locked' });
      return result;
    }

    const migratedIds: string[] = [];

    for (const item of pending) {
      let signed: FreenetPost | null = null;
      try {
        signed = await deps.signPost({
          created_at: item.createdAt,
          handle: item.handle,
          message: item.message,
          ...(item.parent !== null ? { parent: item.parent } : {}),
          authorId: status.authorId,
          ...(status.authorId !== null
            ? { expectedAuthorId: status.authorId }
            : {}),
        });
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        trace('home', 'freenet_migrate_post', {
          localId: item.id,
          ok: false,
          reason: 'sign-failed',
        });
        continue;
      }
      let published = false;
      try {
        published = await deps.publishPost(signed);
      } catch {
        // Publish/queue hand-off failed: leave it unmarked so the next launch
        // retries instead of silently losing the post.
        result.failed += 1;
        trace('home', 'freenet_migrate_post', {
          localId: item.id,
          wireId: signed.id,
          ok: false,
          reason: 'publish-failed',
        });
        continue;
      }
      // `published: false` still means the client accepted the post into its
      // durable outbox (a queued retry), so it is safe to mark as migrated.
      migratedIds.push(item.id);
      result.migrated += 1;
      trace('home', 'freenet_migrate_post', {
        localId: item.id,
        wireId: signed.id,
        ok: true,
        published,
      });
    }

    if (migratedIds.length > 0) {
      deps.markerStore?.write({
        contractId: deps.contractId,
        postIds: [...already, ...migratedIds],
      });
    }
  } catch (error) {
    trace('home', 'freenet_migrate_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}

/* ------------------------------------------------------------------------ */
/* Retired timeline contract → current contract (posts + LikeSets)           */
/* ------------------------------------------------------------------------ */

/** One legacy source: v3 envelope (same wire + signing domain as current). */
type LegacyContractState =
  | {
      form: 'v3';
      posts: FreenetPost[];
      likes: FreenetLikeSet[];
      droppedPosts: number;
      droppedLikes: number;
    }
  | { form: 'v2'; posts: FreenetPost[]; droppedPosts: number };

function decodeStateText(bytes: readonly number[]): string {
  const text = new TextDecoder().decode(Uint8Array.from(bytes));
  return text.replace(/\x00/g, '').trim();
}

/**
 * Parse bytes read from a retired contract. v3 (`{posts, likes}`) is parsed
 * fail-closed with the same field validators as the current contract; v2 (bare
 * `[...]` array, pre-reply/pre-like) is parsed with `parseSignedFreenetPost`
 * (its records already carry handle/pubkey/sig). Anything else is `null`.
 */
export function parseLegacyContractState(
  bytes: readonly number[] | null | undefined,
): LegacyContractState | null {
  if (bytes === null || bytes === undefined) return null;
  const text = decodeStateText(bytes);
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    const posts: FreenetPost[] = [];
    let droppedPosts = 0;
    for (const item of parsed) {
      const post = parseSignedFreenetPost(item);
      if (post !== null) posts.push(post);
      else droppedPosts += 1;
    }
    return { form: 'v2', posts, droppedPosts };
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const raw = parsed as Record<string, unknown>;
  if (!Array.isArray(raw.posts) && !Array.isArray(raw.likes)) return null;
  const posts: FreenetPost[] = [];
  let droppedPosts = 0;
  if (Array.isArray(raw.posts)) {
    for (const item of raw.posts) {
      const post = parseSignedFreenetPost(item);
      if (post !== null) posts.push(post);
      else droppedPosts += 1;
    }
  }
  const likes: FreenetLikeSet[] = [];
  let droppedLikes = 0;
  if (Array.isArray(raw.likes)) {
    for (const item of raw.likes) {
      const likeSet = parseSignedFreenetLikeSet(item);
      if (likeSet !== null) likes.push(likeSet);
      else droppedLikes += 1;
    }
  }
  return { form: 'v3', posts, likes, droppedPosts, droppedLikes };
}

/** Inputs for replaying retired timeline contracts into the current layout. */
export interface MigrateLegacyContractsDeps {
  /** Contract instance id of the CURRENT version (marker key). */
  contractId: string;
  /** Read the raw state bytes of a contract instance; `null` when unreadable. */
  readContractBytes: (contractId: string) => Promise<number[] | null>;
  /**
   * Current shard state (posts + like sets) for dedupe. `null` means the
   * read FAILED (offline / invalid shard bytes): migration must abort without
   * marking so a transient failure never turns into a full re-publish loop.
   */
  readExistingState?: () => Promise<{
    posts: readonly FreenetPost[];
    likes: readonly FreenetLikeSet[];
  } | null>;
  /** Publish a verbatim v3 post without queueing on failure. */
  publishPost: (post: FreenetPost) => Promise<boolean>;
  /** Publish a verbatim v3 like set (only called when legacy has likes). */
  publishLikeSet?: (likeSet: FreenetLikeSet) => Promise<boolean>;
  /** `freenet_identity_status` for re-signing this device's own v2 posts. */
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  /** `signFreenetPost` — Rust signs v3 for the current contract. */
  signPost: (input: {
    created_at: number;
    handle: string;
    message: string;
    parent?: string | null;
    authorId: string | null;
    expectedAuthorId?: string;
  }) => Promise<FreenetPost | null>;
  markerStore: FreenetMigrationStore | null;
  /** Override the retired contract list (tests); defaults to the pinned list. */
  legacyContractIds?: readonly string[];
}

export interface MigrateLegacyContractsResult {
  /** v3 records re-published (verbatim) or own v2 posts re-signed/published. */
  migratedPosts: number;
  /** Legacy LikeSets re-published. */
  migratedLikes: number;
  /** Records that could not be published (retried on the next run). */
  failed: number;
  /** Records already migrated/present, or legacy records that cannot migrate. */
  skipped: number;
  /** v2 posts by OTHER authors: readable but un-re-signable (lost on v2 → v3). */
  v2LostOtherAuthors: number;
}

/** Whether `like` is already represented (same or newer) in `existing`. */
function legacyLikeAlreadyPresent(
  existing: readonly FreenetLikeSet[],
  like: FreenetLikeSet,
): boolean {
  return existing.some(
    (item) =>
      item.author === like.author &&
      (item.sig === like.sig ||
        item.version > like.version ||
        (item.version === like.version && item.updated_at >= like.updated_at)),
  );
}

/**
 * Replay retired timeline contract state into the current shard layout.
 *
 * - v3 retired contracts (previous v3 `E6Zh…`) share the current wire format
 *   AND signing domain, so posts and LikeSets are re-published verbatim:
 *   other people's posts are preserved too and the destination contract
 *   re-verifies every signature. Records already present in the current shards
 *   are skipped.
 * - v2 retired contracts (`CLjr…`, bare array, v2 domain/id) cannot be
 *   re-published verbatim. This device's OWN posts are re-signed for v3 and
 *   published; posts by other authors are counted and traced as lost (we do
 *   not hold their keys).
 * - Unreadable contracts (offline / purged before the web layer could read
 *   them) are traced and left unmarked so a later launch retries.
 * - The marker is written only for records handed off successfully, so a
 *   failure retries and a success is never migrated twice.
 * Never throws (fail-soft, like the rest of the timeline).
 */
export async function migrateLegacyContractsToCurrent(
  deps: MigrateLegacyContractsDeps,
): Promise<MigrateLegacyContractsResult> {
  const result: MigrateLegacyContractsResult = {
    migratedPosts: 0,
    migratedLikes: 0,
    failed: 0,
    skipped: 0,
    v2LostOtherAuthors: 0,
  };
  try {
    const stored = deps.markerStore?.read() ?? null;
    const already =
      stored !== null && stored.contractId === deps.contractId
        ? new Set(stored.postIds)
        : new Set<string>();
    const doneIds: string[] = [];

    let existingCache: {
      postIds: Set<string>;
      likeSets: FreenetLikeSet[];
    } | null = null;
    let existingLoadFailed = false;
    const loadExisting = async (): Promise<{
      postIds: Set<string>;
      likeSets: FreenetLikeSet[];
    } | null> => {
      if (existingCache !== null) return existingCache;
      if (existingLoadFailed) return null;
      let state: {
        posts: readonly FreenetPost[];
        likes: readonly FreenetLikeSet[];
      } | null = null;
      if (deps.readExistingState !== undefined) {
        try {
          state = await deps.readExistingState();
        } catch {
          state = null;
        }
      }
      if (state === null) {
        existingLoadFailed = true;
        return null;
      }
      existingCache = {
        postIds: new Set(state.posts.map((post) => post.id)),
        likeSets: [...state.likes],
      };
      return existingCache;
    };

    const contractIds =
      deps.legacyContractIds ?? FREENET_RETIRED_TIMELINE_CONTRACT_IDS;

    let statusLoaded = false;
    let status: { unlocked: boolean; authorId: string | null } | null = null;
    const loadStatus = async (): Promise<{
      unlocked: boolean;
      authorId: string | null;
    } | null> => {
      if (statusLoaded) return status;
      statusLoaded = true;
      try {
        status = await deps.fetchStatus();
      } catch {
        status = null;
      }
      return status;
    };

    for (const legacyId of contractIds) {
      let bytes: number[] | null = null;
      try {
        bytes = await deps.readContractBytes(legacyId);
      } catch {
        bytes = null;
      }
      if (bytes === null || bytes.length === 0) {
        result.skipped += 1;
        trace('home', 'freenet_migrate_legacy_unreadable', {
          legacyContractId: legacyId,
        });
        continue;
      }
      const legacy = parseLegacyContractState(bytes);
      if (legacy === null) {
        result.skipped += 1;
        trace('home', 'freenet_migrate_legacy_unreadable', {
          legacyContractId: legacyId,
          reason: 'unparseable',
        });
        continue;
      }
      if (legacy.droppedPosts > 0 || (legacy.form === 'v3' && legacy.droppedLikes > 0)) {
        trace('home', 'freenet_migrate_legacy_dropped', {
          legacyContractId: legacyId,
          form: legacy.form,
          droppedPosts: legacy.droppedPosts,
          ...(legacy.form === 'v3' ? { droppedLikes: legacy.droppedLikes } : {}),
        });
      }
      const existing = await loadExisting();
      if (existing === null) {
        // Existing shard state is unreadable: abort WITHOUT marking so the
        // next launch retries instead of re-publishing everything blindly.
        trace('home', 'freenet_migrate_legacy_existing_unavailable', {
          legacyContractId: legacyId,
        });
        return result;
      }

      if (legacy.form === 'v3') {
        for (const post of legacy.posts) {
          const key = `legacy:${legacyId}:post:${post.id}`;
          if (already.has(key)) {
            result.skipped += 1;
            continue;
          }
          if (existing.postIds.has(post.id)) {
            result.skipped += 1;
            doneIds.push(key);
            continue;
          }
          let ok = false;
          try {
            ok = await deps.publishPost(post);
          } catch {
            ok = false;
          }
          if (!ok) {
            result.failed += 1;
            trace('home', 'freenet_migrate_legacy_post', {
              legacyContractId: legacyId,
              wireId: post.id,
              ok: false,
            });
            continue;
          }
          existing.postIds.add(post.id);
          doneIds.push(key);
          result.migratedPosts += 1;
          trace('home', 'freenet_migrate_legacy_post', {
            legacyContractId: legacyId,
            wireId: post.id,
            ok: true,
            form: 'v3',
          });
        }
        for (const likeSet of legacy.likes) {
          const key = `legacy:${legacyId}:like:${likeSet.author}`;
          if (already.has(key)) {
            result.skipped += 1;
            continue;
          }
          if (legacyLikeAlreadyPresent(existing.likeSets, likeSet)) {
            result.skipped += 1;
            doneIds.push(key);
            continue;
          }
          let ok = false;
          if (deps.publishLikeSet !== undefined) {
            try {
              ok = await deps.publishLikeSet(likeSet);
            } catch {
              ok = false;
            }
          }
          if (!ok) {
            result.failed += 1;
            trace('home', 'freenet_migrate_legacy_like', {
              legacyContractId: legacyId,
              author: likeSet.author,
              ok: false,
            });
            continue;
          }
          existing.likeSets.push(likeSet);
          doneIds.push(key);
          result.migratedLikes += 1;
          trace('home', 'freenet_migrate_legacy_like', {
            legacyContractId: legacyId,
            author: likeSet.author,
            ok: true,
          });
        }
        continue;
      }

      // v2 bare array: only THIS device's own posts can be re-signed for v3.
      for (const post of legacy.posts) {
        const key = `legacy:${legacyId}:post:${post.id}`;
        if (already.has(key)) {
          result.skipped += 1;
          continue;
        }
        const identity = await loadStatus();
        const own =
          identity !== null &&
          identity.unlocked &&
          identity.authorId !== null &&
          post.author === identity.authorId;
        if (!own) {
          if (identity !== null && identity.unlocked) {
            // Another author's v2 post: we cannot re-sign it for v3. Do NOT
            // burn it into the marker (the marker is not identity-scoped, so
            // another identity unlocked later on this device must still be
            // able to migrate its own posts); re-evaluate on each launch.
            result.v2LostOtherAuthors += 1;
            result.skipped += 1;
            trace('home', 'freenet_migrate_legacy_v2_lost', {
              legacyContractId: legacyId,
              wireId: post.id,
            });
          } else {
            // Identity locked/unavailable: keep unmarked so a later run with
            // the unlocked identity can migrate its own posts.
            result.skipped += 1;
          }
          continue;
        }
        let signed: FreenetPost | null = null;
        try {
          signed = await deps.signPost({
            created_at: post.created_at,
            handle: post.handle,
            message: post.message,
            authorId: identity?.authorId ?? null,
            expectedAuthorId: identity?.authorId ?? undefined,
          });
        } catch {
          signed = null;
        }
        if (signed === null) {
          result.failed += 1;
          trace('home', 'freenet_migrate_legacy_post', {
            legacyContractId: legacyId,
            wireId: post.id,
            ok: false,
            reason: 'sign-failed',
          });
          continue;
        }
        if (existing.postIds.has(signed.id)) {
          // Re-signed id (created_at/handle/message/parent deterministic) is
          // already present in the current shards: nothing to publish.
          result.skipped += 1;
          doneIds.push(key);
          continue;
        }
        let ok = false;
        try {
          ok = await deps.publishPost(signed);
        } catch {
          ok = false;
        }
        if (!ok) {
          result.failed += 1;
          trace('home', 'freenet_migrate_legacy_post', {
            legacyContractId: legacyId,
            wireId: signed.id,
            ok: false,
            reason: 'publish-failed',
          });
          continue;
        }
        existing.postIds.add(signed.id);
        doneIds.push(key);
        result.migratedPosts += 1;
        trace('home', 'freenet_migrate_legacy_post', {
          legacyContractId: legacyId,
          wireId: signed.id,
          ok: true,
          form: 'v2-resigned',
        });
      }
    }

    if (doneIds.length > 0) {
      deps.markerStore?.write({
        contractId: deps.contractId,
        postIds: [...already, ...doneIds],
      });
    }
    trace('home', 'freenet_migrate_legacy_summary', { ...result });
  } catch (error) {
    trace('home', 'freenet_migrate_legacy_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
