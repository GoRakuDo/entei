/**
 * One-time migration of local / retired timeline posts into the daily
 * Board+chunk timeline contracts.
 * ---------------------------------------------------------------------------
 * The retired timeline contracts stored one flat `{posts, likes}` (v3) or bare
 * `[post]` (v2) array under a single contract id, signed with the old
 * `entei timeline post v1` domain. The current contract stores signed records
 * (`entei timeline record v2`) in per-UTC-day chunks indexed by a daily Board.
 *
 * - Every post is routed to the UTC day of its `created_at`:
 *   `utcDayLabel(post.created_at)`.
 * - Only THIS device's own posts can be re-signed by Rust into the new record
 *   format (the old signature domain cannot be converted to a new record
 *   without the author's key). Other authors' posts are counted and traced as
 *   lost (they cannot be migrated).
 * - Old v3 LikeSet entries cannot be converted either (the new contract stores
 *   one append-only `like` record per press, while a LikeSet has no per-like
 *   timestamp); they are counted/traced as lost.
 * ---------------------------------------------------------------------------
 */

import {
  isCanonicalIdHex,
  parseFreenetTimelineRecord,
  parseSignedFreenetPost,
  utcDayLabel,
  type FreenetPost,
  type FreenetTimelineRecord,
  type SignTimelineRecordInput,
} from './freenet-timeline';
import type { TimelineComment, TimelinePost } from './timeline-store';
import { trace } from '@/features/trace/trace-logger';

/** localStorage key holding the migration marker. */
export const FREENET_MIGRATION_KEY = 'entei.freenet.migration.v1';

/** localStorage key holding the RETIRED-contract → current marker. */
export const FREENET_LEGACY_MIGRATION_KEY = 'entei.freenet.migration.legacy.v1';

/** Marker bucket name for the daily timeline migration. */
export const FREENET_DAILY_MIGRATION_BUCKET = 'timeline-daily-v1';

/** Retired single-contract timeline instances replayed into the daily layout. */
export const FREENET_RETIRED_TIMELINE_CONTRACT_IDS: readonly string[] = [
  'GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j',
  '35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC',
  'HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1',
  'E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ',
  'CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi',
  '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  '2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby',
  'E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu',
  'DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk',
  'GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG',
  '2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ',
  'CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo',
  '2FxSfNkzEdbLsHhWBzPwM71hoxNBmvW9Wb64N85FarUH',
  'Eype2zDXb1EaTs1fcNjeqV9aisaC6qRnVJJrSswE8d3U',
  'AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6',
  '7f5jZExqDLhX3NLRfKrMxaUaqMLWbyehWFKV86qBShYM',
  '5kK13c5U2Lhp2nqAsREe5zJuENQdkVmzwjuaTWcw3yUX',
];

/** Which local posts were already handed to the publish queue, per bucket. */
export interface FreenetMigrationMarker {
  contractId: string;
  postIds: string[];
}

export interface FreenetMigrationStore {
  read(): FreenetMigrationMarker | null;
  write(marker: FreenetMigrationMarker): void;
}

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
        if (typeof parsed.contractId !== 'string' || !Array.isArray(parsed.postIds)) {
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
        // Storage unavailable: next launch retries (publishing is idempotent).
      }
    },
  };
}

async function canonicalOrNull(
  parentId: string,
  canonicalIds?: Readonly<Record<string, string>>,
  resolveCanonicalId?: (
    localId: string,
  ) => string | null | undefined | Promise<string | null | undefined>,
): Promise<string | null> {
  const id = parentId.trim();
  if (id.length === 0) return null;
  if (isCanonicalIdHex(id)) return id;
  const fromMap = canonicalIds?.[id];
  if (fromMap !== undefined && isCanonicalIdHex(fromMap)) return fromMap;
  if (resolveCanonicalId === undefined) return null;
  const resolved = await resolveCanonicalId(id);
  return typeof resolved === 'string' && isCanonicalIdHex(resolved) ? resolved : null;
}

export interface MigrateLocalPostsDeps {
  /** Marker bucket (defaults to the daily timeline bucket). */
  contractId?: string;
  /** Account display name and handle; the single source every signature uses. */
  readOwnDisplay?: () => Promise<{ name: string; handle: string } | null>;
  readLocalPosts: () => Promise<readonly TimelinePost[]>;
  readLocalReplies?: () => Promise<readonly TimelineComment[]>;
  canonicalIds?: Readonly<Record<string, string>>;
  resolveCanonicalId?: (
    localId: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  signRecord: (
    input: SignTimelineRecordInput,
  ) => Promise<FreenetTimelineRecord | null>;
  /** Publish a signed record to the given UTC day's last chunk. */
  publishRecord: (record: FreenetTimelineRecord, day: string) => Promise<boolean>;
  markerStore: FreenetMigrationStore | null;
}

export interface MigrateLocalPostsResult {
  migrated: number;
  failed: number;
  skipped: number;
}

/**
 * Re-sign and publish every local post/reply not yet migrated into its UTC
 * day's timeline chunk. Never throws; a post is marked only after hand-off.
 */
export async function migrateLocalPostsToContract(
  deps: MigrateLocalPostsDeps,
): Promise<MigrateLocalPostsResult> {
  const result: MigrateLocalPostsResult = { migrated: 0, failed: 0, skipped: 0 };
  const bucket = deps.contractId ?? FREENET_DAILY_MIGRATION_BUCKET;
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
      stored !== null && stored.contractId === bucket
        ? new Set(stored.postIds)
        : new Set<string>();
    const doneIds: string[] = [];

    let status: { unlocked: boolean; authorId: string | null } | null = null;
    try {
      status = await deps.fetchStatus();
    } catch {
      status = null;
    }
    if (status === null || !status.unlocked) {
      // Locked identity: nothing can be signed or marked; retry later.
      result.skipped += posts.length + replies.length;
      return result;
    }

    const postsByCanonical = new Map<string, TimelinePost>();
    for (const post of posts) {
      postsByCanonical.set(post.id, post);
      const canonical = await canonicalOrNull(post.id, deps.canonicalIds);
      if (canonical !== null) postsByCanonical.set(canonical, post);
    }

    for (const post of posts) {
      const markerKey = `${utcDayLabel(post.createdAt)}:${post.id}`;
      if (already.has(markerKey)) {
        result.skipped += 1;
        continue;
      }
      const body = post.message.trim();
      if (body.length === 0) {
        result.skipped += 1;
        continue;
      }
      const own = await deps.readOwnDisplay?.().catch(() => null);
      const handle =
        (own?.handle ?? '').trim() || post.authorHandle.trim() || '@unknown';
      const name = (own?.name ?? '').trim() || post.authorName.trim() || handle;
      const parentCanonical = post.parentId
        ? await canonicalOrNull(post.parentId, deps.canonicalIds, deps.resolveCanonicalId)
        : null;
      let signed: FreenetTimelineRecord | null = null;
      try {
        if (post.parentId !== undefined) {
          const parent = parentCanonical
            ? postsByCanonical.get(parentCanonical)
            : undefined;
          if (!parent || parentCanonical === null) {
            result.skipped += 1;
            continue;
          }
          signed = await deps.signRecord({
            kind: 'reply',
            created_at: post.createdAt,
            name,
            handle,
            message: body,
            parent: parentCanonical,
            reply_to_copy: {
              id: parentCanonical,
              author: parent.authorId ?? status.authorId ?? '',
              name: parent.authorName.trim() || parent.authorHandle.trim() || handle,
              handle: parent.authorHandle.trim() || handle,
              message: parent.message,
              created_at: parent.createdAt,
            },
            ...(status.authorId !== null ? { expectedAuthorId: status.authorId } : {}),
          });
        } else {
          signed = await deps.signRecord({
            kind: 'post',
            created_at: post.createdAt,
            name,
            handle,
            message: body,
            parent: null,
            reply_to_copy: null,
            ...(status.authorId !== null ? { expectedAuthorId: status.authorId } : {}),
          });
        }
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        continue;
      }
      const day = utcDayLabel(post.createdAt);
      let ok = false;
      try {
        ok = await deps.publishRecord(signed, day);
      } catch {
        ok = false;
      }
      if (!ok) {
        result.failed += 1;
        continue;
      }
      already.add(markerKey);
      doneIds.push(markerKey);
      result.migrated += 1;
    }

    for (const comment of replies) {
      const markerKey = `${utcDayLabel(comment.createdAt)}:reply:${comment.id}`;
      if (already.has(markerKey)) {
        result.skipped += 1;
        continue;
      }
      const parentCanonical = await canonicalOrNull(
        comment.postId,
        deps.canonicalIds,
        deps.resolveCanonicalId,
      );
      const parent = parentCanonical ? postsByCanonical.get(parentCanonical) : undefined;
      if (parentCanonical === null || !parent) {
        result.skipped += 1;
        continue;
      }
      const body = comment.text.trim();
      if (body.length === 0) {
        result.skipped += 1;
        continue;
      }
      const name = comment.author.name.trim() || comment.author.handle.trim() || '@unknown';
      const handle = comment.author.handle.trim() || '@unknown';
      let signed: FreenetTimelineRecord | null = null;
      try {
        signed = await deps.signRecord({
          kind: 'reply',
          created_at: comment.createdAt,
          name,
          handle,
          message: body,
          parent: parentCanonical,
          reply_to_copy: {
            id: parentCanonical,
            author: parent.authorId ?? status.authorId ?? '',
            name: parent.authorName.trim() || parent.authorHandle.trim() || handle,
            handle: parent.authorHandle.trim() || handle,
            message: parent.message,
            created_at: parent.createdAt,
          },
          ...(status.authorId !== null ? { expectedAuthorId: status.authorId } : {}),
        });
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        continue;
      }
      const day = utcDayLabel(parent.createdAt);
      let ok = false;
      try {
        ok = await deps.publishRecord(signed, day);
      } catch {
        ok = false;
      }
      if (!ok) {
        result.failed += 1;
        continue;
      }
      already.add(markerKey);
      doneIds.push(markerKey);
      result.migrated += 1;
    }

    if (doneIds.length > 0) {
      deps.markerStore?.write({
        contractId: bucket,
        postIds: [...new Set([...already, ...doneIds])],
      });
    }
  } catch (error) {
    trace('home', 'freenet_migrate_local_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}

/* ------------------------------------------------------------------------ */
/* Retired single-contract replay                                            */
/* ------------------------------------------------------------------------ */

function decodeStateText(bytes: readonly number[]): string {
  const text = new TextDecoder().decode(Uint8Array.from(bytes));
  return text.replace(/\x00/g, '').trim();
}

export type LegacyContractState =
  | { form: 'v2'; posts: FreenetPost[]; droppedPosts: number; likesCount: 0 }
  | {
      form: 'v3';
      posts: FreenetPost[];
      droppedPosts: number;
      likesCount: number;
    };

/**
 * Parse bytes read from a retired contract: v3 `{posts, likes}` or v2 bare
 * `[post]` array. Likes are counted only (they cannot be converted to
 * per-press `like` records without losing their original timestamps).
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
    return { form: 'v2', posts, droppedPosts, likesCount: 0 };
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
  const likesCount = Array.isArray(raw.likes) ? raw.likes.length : 0;
  return { form: 'v3', posts, droppedPosts, likesCount };
}

export interface MigrateLegacyContractsDeps {
  legacyContractIds?: readonly string[];
  /**
   * The account's current display name and handle (the single source every
   * signed record uses). A legacy record only carries the handle it was
   * signed with back then — signing with that instead of the profile gives
   * the same post a different id and publishes a second copy of it.
   */
  readOwnDisplay: () => Promise<{ name: string; handle: string } | null>;
  readContractBytes: (contractId: string) => Promise<number[] | null>;
  /** Current chunk records (for id dedupe); `null` aborts without marking. */
  readExistingRecords: () => Promise<readonly FreenetTimelineRecord[] | null>;
  publishRecord: (record: FreenetTimelineRecord, day: string) => Promise<boolean>;
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  signRecord: (
    input: SignTimelineRecordInput,
  ) => Promise<FreenetTimelineRecord | null>;
  markerStore: FreenetMigrationStore | null;
  contractId?: string;
}

export interface MigrateLegacyContractsResult {
  migratedPosts: number;
  migratedLikes: number;
  failed: number;
  skipped: number;
  /** Other authors' posts that cannot be re-signed into the new record format. */
  lostOtherAuthors: number;
  /** Old LikeSet entries that cannot be converted to append-only like records. */
  lostLikes: number;
}

/**
 * Replay retired single-contract posts into the UTC day of each post's
 * `created_at`. Only this identity's own posts can be re-signed; others are
 * counted/traced. Never throws.
 */
export async function migrateLegacyContractsToCurrent(
  deps: MigrateLegacyContractsDeps,
): Promise<MigrateLegacyContractsResult> {
  const result: MigrateLegacyContractsResult = {
    migratedPosts: 0,
    migratedLikes: 0,
    failed: 0,
    skipped: 0,
    lostOtherAuthors: 0,
    lostLikes: 0,
  };
  const bucket = deps.contractId ?? FREENET_DAILY_MIGRATION_BUCKET;
  try {
    const stored = deps.markerStore?.read() ?? null;
    const already =
      stored !== null && stored.contractId === bucket
        ? new Set(stored.postIds)
        : new Set<string>();
    const doneIds: string[] = [];

    let existingRecords: readonly FreenetTimelineRecord[] | null = null;
    try {
      existingRecords = await deps.readExistingRecords();
    } catch {
      existingRecords = null;
    }
    if (existingRecords === null) {
      trace('home', 'freenet_migrate_legacy_existing_unavailable', {});
      return result;
    }
    const existingIds = new Set(existingRecords.map((record) => record.id));

    let status: { unlocked: boolean; authorId: string | null } | null = null;
    let statusLoaded = false;
    const loadStatus = async () => {
      if (statusLoaded) return status;
      statusLoaded = true;
      try {
        status = await deps.fetchStatus();
      } catch {
        status = null;
      }
      return status;
    };

    const contractIds =
      deps.legacyContractIds ?? FREENET_RETIRED_TIMELINE_CONTRACT_IDS;
    for (const legacyId of contractIds) {
      let bytes: number[] | null = null;
      try {
        bytes = await deps.readContractBytes(legacyId);
      } catch {
        bytes = null;
      }
      if (bytes === null || bytes.length === 0) {
        result.skipped += 1;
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
      if (legacy.likesCount > 0) {
        result.lostLikes += legacy.likesCount;
        trace('home', 'freenet_migrate_legacy_likes_unconvertible', {
          legacyContractId: legacyId,
          count: legacy.likesCount,
        });
      }
      if (legacy.droppedPosts > 0) {
        trace('home', 'freenet_migrate_legacy_dropped', {
          legacyContractId: legacyId,
          droppedPosts: legacy.droppedPosts,
        });
      }
      const postsById = new Map<string, FreenetPost>();
      for (const post of legacy.posts) postsById.set(post.id, post);
      const identity = await loadStatus();
      const display = await deps.readOwnDisplay().catch(() => null);
      const ownHandle = (display?.handle ?? '').trim();
      const ownName = (display?.name ?? '').trim();

      for (const post of legacy.posts) {
        const key = `legacy:${legacyId}:post:${post.id}`;
        if (already.has(key)) {
          result.skipped += 1;
          continue;
        }
        const own =
          identity !== null &&
          identity.unlocked &&
          identity.authorId !== null &&
          post.author === identity.authorId;
        if (!own) {
          result.lostOtherAuthors += 1;
          result.skipped += 1;
          trace('home', 'freenet_migrate_legacy_other_author_lost', {
            legacyContractId: legacyId,
            wireId: post.id,
          });
          continue;
        }
        const parentPost = post.parent ? postsById.get(post.parent) : undefined;
        let signed: FreenetTimelineRecord | null = null;
        try {
          if (post.parent !== null) {
            if (!parentPost) {
              result.skipped += 1;
              continue;
            }
            signed = await deps.signRecord({
              kind: 'reply',
              created_at: post.created_at,
              name: ownName || post.handle,
              handle: ownHandle || post.handle,
              message: post.message,
              parent: post.parent,
              reply_to_copy: {
                id: parentPost.id,
                author: parentPost.author,
                name: ownName || parentPost.handle,
                handle: ownHandle || parentPost.handle,
                message: parentPost.message,
                created_at: parentPost.created_at,
              },
              expectedAuthorId: identity.authorId ?? undefined,
            });
          } else {
            signed = await deps.signRecord({
              kind: 'post',
              created_at: post.created_at,
              name: ownName || post.handle,
              handle: ownHandle || post.handle,
              message: post.message,
              parent: null,
              reply_to_copy: null,
              expectedAuthorId: identity.authorId ?? undefined,
            });
          }
        } catch {
          signed = null;
        }
        if (signed === null) {
          result.failed += 1;
          continue;
        }
        if (existingIds.has(signed.id)) {
          result.skipped += 1;
          doneIds.push(key);
          continue;
        }
        const day = utcDayLabel(post.created_at);
        let ok = false;
        try {
          ok = await deps.publishRecord(signed, day);
        } catch {
          ok = false;
        }
        if (!ok) {
          result.failed += 1;
          trace('home', 'freenet_migrate_legacy_post', {
            legacyContractId: legacyId,
            wireId: signed.id,
            ok: false,
          });
          continue;
        }
        existingIds.add(signed.id);
        doneIds.push(key);
        result.migratedPosts += 1;
        trace('home', 'freenet_migrate_legacy_post', {
          legacyContractId: legacyId,
          wireId: signed.id,
          ok: true,
          day,
        });
      }
    }
    if (doneIds.length > 0) {
      deps.markerStore?.write({
        contractId: bucket,
        postIds: [...new Set([...already, ...doneIds])],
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

/** Exported for tests: parse one new-format record through the fail-closed parser. */
export function parseMigratedRecord(value: unknown): FreenetTimelineRecord | null {
  return parseFreenetTimelineRecord(value);
}
