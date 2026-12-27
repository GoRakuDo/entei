/**
 * Migration of local / RETIRED timeline posts into the daily Board+chunk
 * timeline contracts.
 * ---------------------------------------------------------------------------
 * There are two passes, both idempotent and marker-based:
 *
 * 1. `migrateLocalPostsToContract` — this device's local store → current
 *    contract (posts routed to the UTC day of `created_at`).
 * 2. `migrateRetiredContractsToCurrent` — EVERY retired timeline contract id
 *    (the full Rust `RETIRED_TIMELINE_CONTRACT_IDS` list, never a web-side
 *    copy) → current contract. A retired instance is read raw, decoded
 *    leniently (old signing domain / id derivation / EB compression accepted,
 *    delete+purge markers KEPT) and each record is either republished VERBATIM
 *    (valid under the current rules) or, when it is this identity's own
 *    record, re-signed with the current identity. Other authors' invalid
 *    records are counted/traced and skipped. The retired ids stay in the list
 *    forever so a fresh install / new device can still migrate.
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
import { isEbCompressedState } from './freenet-eb1';
import type { TimelineComment, TimelinePost } from './timeline-store';
import { trace } from '@/features/trace/trace-logger';

/** localStorage key holding the migration marker. */
export const FREENET_MIGRATION_KEY = 'entei.freenet.migration.v1';

/** localStorage key holding the RETIRED-contract → current marker. */
export const FREENET_LEGACY_MIGRATION_KEY = 'entei.freenet.migration.legacy.v1';

/** Marker bucket name for the daily timeline migration. */
export const FREENET_DAILY_MIGRATION_BUCKET = 'timeline-daily-v1';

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

/** Marker key recording that ONE retired contract instance was migrated. */
export function retiredMigrationKey(retiredContractId: string): string {
  return `retired:${retiredContractId}:done`;
}

/** Raw-state read result of one retired contract instance. */
export type RetiredStateRead =
  | { kind: 'ok'; bytes: number[] }
  | { kind: 'empty' }
  | { kind: 'error'; reason?: string };

export interface MigrateRetiredContractsDeps {
  /**
   * EVERY retired timeline contract id. Always the Rust
   * `RETIRED_TIMELINE_CONTRACT_IDS` list (via
   * `freenet_retired_timeline_contract_ids`) — never a web-side copy, so a
   * rotation that appends its new retired id is migrated automatically.
   */
  retiredContractIds: readonly string[];
  /**
   * The account's current display name and handle (the single source every
   * signed record uses). A retired record only carries the handle it was
   * signed with back then — signing with that instead of the profile gives
   * the same post a different id and publishes a second copy of it.
   */
  readOwnDisplay: () => Promise<{ name: string; handle: string } | null>;
  /**
   * RAW (still encoded) state of one retired instance. `empty` (instance not
   * hosted) and `error` never mark the instance done: a fresh device must
   * still be able to migrate it once the node has it.
   */
  readContractState: (contractId: string) => Promise<RetiredStateRead>;
  /**
   * Lenient decode of a retired CHUNK-generation state (old signing domain /
   * id derivation accepted, delete+purge markers kept) → `{records}` JSON
   * text. `null` = unreadable (fail-closed: no marker).
   */
  decodeRetiredStateBytes: (bytes: readonly number[]) => Promise<string | null>;
  /** Current-rules validity of one record: the "republish verbatim" test. */
  isRecordValid: (record: FreenetTimelineRecord) => Promise<boolean>;
  /** Current chunk records (id dedupe); `null` aborts without marking. */
  readExistingRecords: () => Promise<readonly FreenetTimelineRecord[] | null>;
  publishRecord: (record: FreenetTimelineRecord, day: string) => Promise<boolean>;
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  signRecord: (
    input: SignTimelineRecordInput,
  ) => Promise<FreenetTimelineRecord | null>;
  markerStore: FreenetMigrationStore | null;
  contractId?: string;
}

export interface MigrateRetiredContractsResult {
  /** Retired instances successfully read this pass. */
  contractsRead: number;
  /** Retired instances fully carried (marker written; never re-read). */
  contractsDone: number;
  /** Records/posts parsed out of the retired states. */
  recordsRead: number;
  /** Records valid under the current rules, republished unchanged. */
  republishedVerbatim: number;
  /** Own records re-signed with the current identity and republished. */
  reSigned: number;
  /** Records deliberately not carried (already present, other author, ...). */
  skipped: number;
  /** Sign/publish/read failures (their instance stays unmarked → retried). */
  failed: number;
  /** Other authors' retired records that fail current validation. */
  lostOtherAuthors: number;
  /** Legacy v3 LikeSet entries (no per-like timestamp: unconvertible). */
  lostLikes: number;
}

interface ChunkSource {
  contractId: string;
  record: FreenetTimelineRecord;
}

interface LegacySource {
  contractId: string;
  post: FreenetPost;
}

interface RetiredPlan {
  contractId: string;
  record: FreenetTimelineRecord;
  day: string;
  mode: 'verbatim' | 'resigned';
}

/**
 * Parse a lenient-decoded retired chunk state `{schema_version, records}`.
 * Shape only (no signature rules): the current signing domain rejects a
 * retired generation's records, so validity is decided per record by
 * `isRecordValid` and invalid own records are re-signed. Records that do not
 * even have the wire shape are counted (`dropped`) and skipped.
 */
export function parseRetiredChunkState(
  text: string,
): { records: FreenetTimelineRecord[]; dropped: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (parsed === null) return { records: [], dropped: 0 };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (!Array.isArray(raw.records)) return null;
  const records: FreenetTimelineRecord[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of raw.records) {
    const record = parseFreenetTimelineRecord(item);
    if (record === null || seen.has(record.id)) {
      dropped += 1;
      continue;
    }
    seen.add(record.id);
    records.push(record);
  }
  return { records, dropped };
}

/**
 * Carry EVERY retired timeline contract's records into the current daily
 * Board+chunk contract. One generic pass over the full retired list:
 *
 * - A retired CHUNK-generation state is decoded leniently and each record is
 *   either republished VERBATIM (valid under the current rules) or — when it is
 *   THIS identity's own record — re-signed with the current identity (parent
 *   pointers follow the old→new id rename). Other authors' invalid records are
 *   counted/traced and skipped. Likes, replies and delete/purge markers are all
 *   carried (a post deleted in the retired state stays deleted).
 * - A retired FLAT v2/v3 state (`{posts, likes}` / `[post]`) is replayed the
 *   same way (own posts only; old LikeSet entries are counted as unconvertible).
 * - Idempotent and marker-based per retired contract id: an instance is marked
 *   done ONLY after every record it produced was published (or already present),
 *   and a finished instance is never read again. The retired ids stay in the
 *   list forever so a fresh install / new device can still migrate.
 *
 * Never throws.
 */
export async function migrateRetiredContractsToCurrent(
  deps: MigrateRetiredContractsDeps,
): Promise<MigrateRetiredContractsResult> {
  const result: MigrateRetiredContractsResult = {
    contractsRead: 0,
    contractsDone: 0,
    recordsRead: 0,
    republishedVerbatim: 0,
    reSigned: 0,
    skipped: 0,
    failed: 0,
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
    const newMarkerKeys: string[] = [];

    let existingRecords: readonly FreenetTimelineRecord[] | null = null;
    try {
      existingRecords = await deps.readExistingRecords();
    } catch {
      existingRecords = null;
    }
    if (existingRecords === null) {
      trace('home', 'freenet_migrate_retired_existing_unavailable', {});
      return result;
    }
    const existingIds = new Set(existingRecords.map((record) => record.id));

    let identity: { unlocked: boolean; authorId: string | null } | null = null;
    try {
      identity = await deps.fetchStatus();
    } catch {
      identity = null;
    }
    if (identity === null || !identity.unlocked || identity.authorId === null) {
      // Locked identity: nothing can be validated as own or re-signed, and no
      // instance may be marked done. Retry on a later launch.
      trace('home', 'freenet_migrate_retired_locked', {});
      return result;
    }
    const ownAuthorId = identity.authorId;

    /* ---- read every not-yet-done retired instance ---- */
    const chunkSources: ChunkSource[] = [];
    const legacySources: LegacySource[] = [];
    const readableContracts: string[] = [];
    const failedContracts = new Set<string>();

    for (const retiredId of deps.retiredContractIds) {
      if (already.has(retiredMigrationKey(retiredId))) continue;
      let read: RetiredStateRead;
      try {
        read = await deps.readContractState(retiredId);
      } catch (error) {
        read = {
          kind: 'error',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      if (read.kind !== 'ok') {
        // Missing / unreadable instance: never marked done, so a fresh device
        // can still migrate it later.
        result.skipped += 1;
        if (read.kind === 'error') {
          trace('home', 'freenet_migrate_retired_read_failed', {
            retiredContractId: retiredId,
            reason: read.reason ?? 'unknown',
          });
        }
        continue;
      }
      if (read.bytes.length === 0) {
        result.skipped += 1;
        continue;
      }
      result.contractsRead += 1;

      // Flat legacy generation (v2 bare `[post]` / v3 `{posts, likes}`) is
      // plain JSON and never EB-compressed.
      if (!isEbCompressedState(read.bytes)) {
        const legacy = parseLegacyContractState(read.bytes);
        if (legacy !== null) {
          readableContracts.push(retiredId);
          if (legacy.likesCount > 0) {
            result.lostLikes += legacy.likesCount;
            trace('home', 'freenet_migrate_legacy_likes_unconvertible', {
              retiredContractId: retiredId,
              count: legacy.likesCount,
            });
          }
          if (legacy.droppedPosts > 0) {
            trace('home', 'freenet_migrate_legacy_dropped', {
              retiredContractId: retiredId,
              droppedPosts: legacy.droppedPosts,
            });
          }
          for (const post of legacy.posts) {
            legacySources.push({ contractId: retiredId, post });
          }
          continue;
        }
      }

      // Chunk generation (EB2 blocks / EB1 / plain `{schema_version, records}`).
      let text: string | null = null;
      try {
        text = await deps.decodeRetiredStateBytes(read.bytes);
      } catch {
        text = null;
      }
      const parsed = text === null ? null : parseRetiredChunkState(text);
      if (parsed === null) {
        result.failed += 1;
        failedContracts.add(retiredId);
        trace('home', 'freenet_migrate_retired_unreadable', {
          retiredContractId: retiredId,
        });
        continue;
      }
      readableContracts.push(retiredId);
      if (parsed.dropped > 0) {
        result.skipped += parsed.dropped;
        trace('home', 'freenet_migrate_retired_dropped', {
          retiredContractId: retiredId,
          dropped: parsed.dropped,
        });
      }
      for (const record of parsed.records) {
        chunkSources.push({ contractId: retiredId, record });
      }
    }

    result.recordsRead = chunkSources.length + legacySources.length;

    /* ---- classify chunk records ---- */
    const dayById = new Map<string, string>();
    const oldToNew = new Map<string, string>();
    const needsResign = new Set<string>();
    const plans: RetiredPlan[] = [];
    const resignQueue: ChunkSource[] = [];

    for (const source of chunkSources) {
      const { record } = source;
      if (existingIds.has(record.id)) {
        result.skipped += 1;
        dayById.set(record.id, utcDayLabel(record.created_at));
        continue;
      }
      let valid = false;
      try {
        valid = await deps.isRecordValid(record);
      } catch {
        valid = false;
      }
      if (valid) {
        const day = utcDayLabel(record.created_at);
        if (record.kind === 'post') dayById.set(record.id, day);
        plans.push({ contractId: source.contractId, record, day, mode: 'verbatim' });
        continue;
      }
      needsResign.add(record.id);
      resignQueue.push(source);
    }

    // Seed parent days from the top-level posts first.
    for (const source of chunkSources) {
      if (source.record.kind === 'post') {
        dayById.set(source.record.id, utcDayLabel(source.record.created_at));
      }
    }
    const dayFor = (record: FreenetTimelineRecord): string => {
      if (record.kind === 'post' || record.parent === null) {
        return utcDayLabel(record.created_at);
      }
      const mapped = oldToNew.get(record.parent) ?? record.parent;
      return (
        dayById.get(mapped) ??
        dayById.get(record.parent) ??
        utcDayLabel(record.created_at)
      );
    };

    const ownDisplay = await deps.readOwnDisplay().catch(() => null);
    const ownName = (ownDisplay?.name ?? '').trim();
    const ownHandle = (ownDisplay?.handle ?? '').trim();

    const resign = async (
      record: FreenetTimelineRecord,
      parentOut: string | null,
    ): Promise<FreenetTimelineRecord | null> => {
      const base = {
        created_at: record.created_at,
        name: ownName || record.name,
        handle: ownHandle || record.handle,
        expectedAuthorId: ownAuthorId,
      };
      try {
        if (record.kind === 'post') {
          return await deps.signRecord({
            ...base,
            kind: 'post',
            message: record.message,
            parent: null,
            reply_to_copy: null,
          });
        }
        if (parentOut === null) return null;
        if (record.kind === 'reply') {
          const copy = record.reply_to_copy;
          if (copy === null) return null;
          return await deps.signRecord({
            ...base,
            kind: 'reply',
            message: record.message,
            parent: parentOut,
            reply_to_copy: { ...copy, id: parentOut },
          });
        }
        // like / delete / purge: fixed message (= kind name), parent = target.
        return await deps.signRecord({
          ...base,
          kind: record.kind,
          message: record.kind,
          parent: parentOut,
          reply_to_copy: null,
        });
      } catch {
        return null;
      }
    };

    // A record whose parent is itself a retired record being re-signed must
    // wait for the parent's new id so the parent pointer follows the rename.
    let pendingResign = resignQueue;
    let progressed = true;
    while (progressed && pendingResign.length > 0) {
      progressed = false;
      const next: ChunkSource[] = [];
      for (const source of pendingResign) {
        const { record } = source;
        if (record.author !== ownAuthorId) {
          result.lostOtherAuthors += 1;
          result.skipped += 1;
          trace('home', 'freenet_migrate_retired_other_author_lost', {
            retiredContractId: source.contractId,
            wireId: record.id,
            kind: record.kind,
          });
          continue;
        }
        const parent = record.parent;
        if (parent !== null && needsResign.has(parent) && !oldToNew.has(parent)) {
          next.push(source);
          continue;
        }
        const parentOut = parent === null ? null : (oldToNew.get(parent) ?? parent);
        const signed = await resign(record, parentOut);
        if (signed === null) {
          result.failed += 1;
          failedContracts.add(source.contractId);
          trace('home', 'freenet_migrate_retired_resign_failed', {
            retiredContractId: source.contractId,
            wireId: record.id,
            kind: record.kind,
          });
          continue;
        }
        oldToNew.set(record.id, signed.id);
        const day = dayFor(record);
        dayById.set(signed.id, day);
        dayById.set(record.id, day);
        plans.push({ contractId: source.contractId, record: signed, day, mode: 'resigned' });
        progressed = true;
      }
      pendingResign = next;
    }
    for (const source of pendingResign) {
      // Unresolvable parent chain: never mark the instance done (retry later).
      result.failed += 1;
      failedContracts.add(source.contractId);
    }

    /* ---- legacy flat posts (old wire domain → always re-signed, own only) ---- */
    const legacyById = new Map<string, FreenetPost>();
    for (const source of legacySources) legacyById.set(source.post.id, source.post);
    for (const source of legacySources) {
      const post = source.post;
      if (post.author !== ownAuthorId) {
        result.lostOtherAuthors += 1;
        result.skipped += 1;
        trace('home', 'freenet_migrate_legacy_other_author_lost', {
          retiredContractId: source.contractId,
          wireId: post.id,
        });
        continue;
      }
      let signed: FreenetTimelineRecord | null = null;
      try {
        if (post.parent !== null) {
          const parentPost = legacyById.get(post.parent);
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
            expectedAuthorId: ownAuthorId,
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
            expectedAuthorId: ownAuthorId,
          });
        }
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        failedContracts.add(source.contractId);
        continue;
      }
      if (existingIds.has(signed.id)) {
        result.skipped += 1;
        continue;
      }
      const day = utcDayLabel(post.created_at);
      plans.push({ contractId: source.contractId, record: signed, day, mode: 'resigned' });
    }

    /* ---- publish (idempotent: an id already in the current state is skipped) ---- */
    for (const plan of plans) {
      if (existingIds.has(plan.record.id)) {
        result.skipped += 1;
        continue;
      }
      let ok = false;
      try {
        ok = await deps.publishRecord(plan.record, plan.day);
      } catch {
        ok = false;
      }
      if (!ok) {
        result.failed += 1;
        failedContracts.add(plan.contractId);
        trace('home', 'freenet_migrate_retired_publish', {
          retiredContractId: plan.contractId,
          wireId: plan.record.id,
          kind: plan.record.kind,
          ok: false,
          day: plan.day,
        });
        continue;
      }
      existingIds.add(plan.record.id);
      if (plan.mode === 'verbatim') result.republishedVerbatim += 1;
      else result.reSigned += 1;
    }

    /* ---- per-retired-contract done markers (never on failure) ---- */
    for (const retiredId of readableContracts) {
      if (failedContracts.has(retiredId)) continue;
      const key = retiredMigrationKey(retiredId);
      if (already.has(key)) continue;
      already.add(key);
      newMarkerKeys.push(key);
      result.contractsDone += 1;
    }
    if (newMarkerKeys.length > 0) {
      deps.markerStore?.write({
        contractId: bucket,
        postIds: [...new Set([...already])],
      });
    }
    trace('home', 'freenet_migrate_retired_summary', { ...result });
  } catch (error) {
    trace('home', 'freenet_migrate_retired_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}

/** Exported for tests: parse one new-format record through the fail-closed parser. */
export function parseMigratedRecord(value: unknown): FreenetTimelineRecord | null {
  return parseFreenetTimelineRecord(value);
}
