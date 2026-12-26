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

import type { FreenetPost } from './freenet-timeline';
import type { TimelinePost } from './timeline-store';
import { trace } from '@/features/trace/trace-logger';

/** localStorage key holding the migration marker. */
export const FREENET_MIGRATION_KEY = 'entei.freenet.migration.v1';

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
        const raw = resolved.getItem(FREENET_MIGRATION_KEY);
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
        resolved.setItem(FREENET_MIGRATION_KEY, JSON.stringify(marker));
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
  /** `freenet_identity_status`; `null` when unavailable. */
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  /** `signFreenetPost` — Rust signs for the current contract version. */
  signPost: (input: {
    created_at: number;
    handle: string;
    message: string;
    authorId: string | null;
  }) => Promise<FreenetPost | null>;
  /** The timeline client's durable publish queue. */
  publishPost: (post: FreenetPost) => Promise<boolean>;
  markerStore: FreenetMigrationStore | null;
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
    if (posts.length === 0) return result;

    const stored = deps.markerStore?.read() ?? null;
    const already =
      stored !== null && stored.contractId === deps.contractId
        ? new Set(stored.postIds)
        : new Set<string>();
    const pending = posts.filter((post) => !already.has(post.id));
    if (pending.length === 0) {
      result.skipped = posts.length;
      return result;
    }

    const status = await deps.fetchStatus();
    if (status === null || !status.unlocked) {
      // Nothing signed, nothing marked: the next launch retries.
      result.skipped = pending.length;
      trace('home', 'freenet_migrate_skipped', { reason: 'locked' });
      return result;
    }

    const migratedIds: string[] = [];

    for (const post of pending) {
      let signed: FreenetPost | null = null;
      try {
        signed = await deps.signPost({
          created_at: post.createdAt,
          handle: post.authorHandle,
          message: post.message,
          authorId: status.authorId,
        });
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        trace('home', 'freenet_migrate_post', {
          localId: post.id,
          ok: false,
          reason: 'sign-failed',
        });
        continue;
      }
      let published = false;
      try {
        published = await deps.publishPost(signed);
      } catch {
        published = false;
      }
      // `published: false` still means the client accepted the post into its
      // durable outbox (a queued retry), so it is safe to mark as migrated.
      migratedIds.push(post.id);
      result.migrated += 1;
      trace('home', 'freenet_migrate_post', {
        localId: post.id,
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
    result.skipped = posts.length - pending.length;
  } catch (error) {
    trace('home', 'freenet_migrate_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
