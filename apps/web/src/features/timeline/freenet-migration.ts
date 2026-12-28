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
  FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH,
  resolveRetiredTimelineContractIdsForLabels,
  isCanonicalIdHex,
  isValidChunkLabel,
  isValidDayLabel,
  parseFreenetTimelineRecord,
  parseSignedFreenetPost,
  recentUtcDays,
  utcDayLabel,
  type FreenetPost,
  type FreenetReplyToCopy,
  type FreenetTimelineRecord,
  type SignTimelineRecordInput,
} from './freenet-timeline';
import { isEbCompressedState } from './freenet-eb1';
import { isPlaceholderHandle, isPlaceholderName } from './freenet-profile';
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
  /** Current chunk code hash for generation-scoped markers (defaults to pin). */
  currentChunkCodeHash?: string;
  /** Current contract records (canonical-id existence is the source of truth). */
  readExistingRecords?: () => Promise<readonly FreenetTimelineRecord[] | null>;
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

function localMarkerKey(
  authorId: string,
  chunkCodeHash: string,
  source: 'local-post' | 'local-reply',
  day: string,
  localId: string,
): string {
  return `${authorId}:${chunkCodeHash}:${source}:${day}:${localId}`;
}

const FREENET_CURRENT_GEN = FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH;

function snapshotFromRecord(record: FreenetTimelineRecord): FreenetReplyToCopy {
  return {
    id: record.id,
    author: record.author,
    name: record.name,
    handle: record.handle,
    message: record.message,
    created_at: record.created_at,
  };
}

/** A non-placeholder display value (trimmed), or `null` when empty/placeholder. */
function realDisplayValue(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0 || isPlaceholderName(trimmed) || isPlaceholderHandle(trimmed)) {
    return null;
  }
  return trimmed;
}

/** True when a signed record's display fields still carry a legacy placeholder. */
function hasPlaceholderDisplay(name: string, handle: string): boolean {
  return realDisplayValue(name) === null || realDisplayValue(handle) === null;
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

    let status: { unlocked: boolean; authorId: string | null } | null = null;
    try {
      status = await deps.fetchStatus();
    } catch {
      status = null;
    }
    if (status === null || !status.unlocked || status.authorId === null) {
      result.skipped += posts.length + replies.length;
      return result;
    }
    const authorId = status.authorId;
    const codeHash = deps.currentChunkCodeHash ?? FREENET_CURRENT_GEN;

    let existingRecords: readonly FreenetTimelineRecord[] | null = null;
    if (deps.readExistingRecords !== undefined) {
      try {
        existingRecords = await deps.readExistingRecords();
      } catch {
        existingRecords = null;
      }
      if (existingRecords === null) {
        // Fail closed: without the current contract state we cannot prove an
        // id is absent, so do not re-sign or re-publish blindly.
        result.skipped += posts.length + replies.length;
        return result;
      }
    }
    const existingIds = new Set((existingRecords ?? []).map((record) => record.id));
    const existingById = new Map(
      (existingRecords ?? []).map((record) => [record.id, record]),
    );

    const stored = deps.markerStore?.read() ?? null;
    const already =
      stored !== null && stored.contractId === bucket
        ? new Set(stored.postIds)
        : new Set<string>();
    const doneIds: string[] = [];

    const postsByCanonical = new Map<string, TimelinePost>();
    for (const post of posts) {
      postsByCanonical.set(post.id, post);
      const canonical = await canonicalOrNull(post.id, deps.canonicalIds);
      if (canonical !== null) postsByCanonical.set(canonical, post);
      if (typeof post.wireId === 'string' && isCanonicalIdHex(post.wireId)) {
        postsByCanonical.set(post.wireId, post);
      }
    }

    const own = await deps.readOwnDisplay?.().catch(() => null);
    const ownHandle = realDisplayValue(own?.handle) ?? '@unknown';
    const ownName = realDisplayValue(own?.name) ?? ownHandle;

    const postAlreadyExists = async (post: TimelinePost): Promise<boolean> => {
      const candidates = new Set<string>();
      if (isCanonicalIdHex(post.id)) candidates.add(post.id);
      if (typeof post.wireId === 'string' && isCanonicalIdHex(post.wireId)) {
        candidates.add(post.wireId);
      }
      const fromMap = deps.canonicalIds?.[post.id];
      if (fromMap !== undefined && isCanonicalIdHex(fromMap)) candidates.add(fromMap);
      const resolved = await canonicalOrNull(
        post.id,
        deps.canonicalIds,
        deps.resolveCanonicalId,
      );
      if (resolved !== null) candidates.add(resolved);
      for (const candidate of candidates) {
        if (existingIds.has(candidate)) return true;
      }
      return false;
    };

    for (const post of posts) {
      const day = utcDayLabel(post.createdAt);
      const markerKey = localMarkerKey(authorId, codeHash, 'local-post', day, post.id);
      if (already.has(markerKey)) {
        result.skipped += 1;
        continue;
      }
      const body = post.message.trim();
      if (body.length === 0) {
        result.skipped += 1;
        continue;
      }
      if (await postAlreadyExists(post)) {
        // The canonical id already lives in the current contract state.
        result.skipped += 1;
        continue;
      }
      const handle = realDisplayValue(post.authorHandle) ?? ownHandle;
      const name = realDisplayValue(post.authorName) ?? (ownName || handle);
      let signed: FreenetTimelineRecord | null = null;
      let targetDay = day;
      try {
        if (post.parentId !== undefined) {
          const parentCanonical = await canonicalOrNull(
            post.parentId,
            deps.canonicalIds,
            deps.resolveCanonicalId,
          );
          if (parentCanonical === null) {
            result.skipped += 1;
            continue;
          }
          const parentLocal = postsByCanonical.get(parentCanonical);
          const parentExisting = existingById.get(parentCanonical);
          let parentCopy: FreenetReplyToCopy | null = null;
          if (parentLocal !== undefined) {
            parentCopy = {
              id: parentCanonical,
              author: parentLocal.authorId ?? authorId,
              name:
                parentLocal.authorName.trim() ||
                parentLocal.authorHandle.trim() ||
                ownName,
              handle: parentLocal.authorHandle.trim() || ownHandle,
              message: parentLocal.message,
              created_at: parentLocal.createdAt,
            };
            targetDay = utcDayLabel(parentLocal.createdAt);
          } else if (parentExisting !== undefined) {
            parentCopy = snapshotFromRecord(parentExisting);
            targetDay = utcDayLabel(parentExisting.created_at);
          } else {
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
            reply_to_copy: parentCopy,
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
      if (existingIds.has(signed.id)) {
        result.skipped += 1;
        already.add(markerKey);
        doneIds.push(markerKey);
        continue;
      }
      let ok = false;
      try {
        ok = await deps.publishRecord(signed, targetDay);
      } catch {
        ok = false;
      }
      if (!ok) {
        result.failed += 1;
        continue;
      }
      existingIds.add(signed.id);
      already.add(markerKey);
      doneIds.push(markerKey);
      result.migrated += 1;
    }

    for (const comment of replies) {
      const day = utcDayLabel(comment.createdAt);
      const markerKey = localMarkerKey(authorId, codeHash, 'local-reply', day, comment.id);
      if (already.has(markerKey)) {
        result.skipped += 1;
        continue;
      }
      const body = comment.text.trim();
      if (body.length === 0) {
        result.skipped += 1;
        continue;
      }
      const replyCandidates = new Set<string>();
      if (typeof comment.wireId === 'string' && isCanonicalIdHex(comment.wireId)) {
        replyCandidates.add(comment.wireId);
      }
      if (isCanonicalIdHex(comment.id)) replyCandidates.add(comment.id);
      const fromMap = deps.canonicalIds?.[comment.id];
      if (fromMap !== undefined && isCanonicalIdHex(fromMap)) replyCandidates.add(fromMap);
      const resolvedReply = await canonicalOrNull(
        comment.id,
        deps.canonicalIds,
        deps.resolveCanonicalId,
      );
      if (resolvedReply !== null) replyCandidates.add(resolvedReply);
      if ([...replyCandidates].some((candidate) => existingIds.has(candidate))) {
        result.skipped += 1;
        continue;
      }
      let parentCanonical = await canonicalOrNull(
        comment.postId,
        deps.canonicalIds,
        deps.resolveCanonicalId,
      );
      if (
        parentCanonical === null &&
        comment.replyToCopy !== undefined &&
        isCanonicalIdHex(comment.replyToCopy.id)
      ) {
        parentCanonical = comment.replyToCopy.id;
      }
      if (parentCanonical === null) {
        result.skipped += 1;
        continue;
      }
      const parentLocal = postsByCanonical.get(parentCanonical);
      const parentExisting = existingById.get(parentCanonical);
      let parentCopy: FreenetReplyToCopy | null = null;
      let targetDay = day;
      if (parentLocal !== undefined) {
        parentCopy = {
          id: parentCanonical,
          author: parentLocal.authorId ?? authorId,
          name:
            parentLocal.authorName.trim() ||
            parentLocal.authorHandle.trim() ||
            ownName,
          handle: parentLocal.authorHandle.trim() || ownHandle,
          message: parentLocal.message,
          created_at: parentLocal.createdAt,
        };
        targetDay = utcDayLabel(parentLocal.createdAt);
      } else if (parentExisting !== undefined) {
        parentCopy = snapshotFromRecord(parentExisting);
        targetDay = utcDayLabel(parentExisting.created_at);
      } else if (
        comment.replyToCopy !== undefined &&
        comment.replyToCopy.id === parentCanonical
      ) {
        parentCopy = { ...comment.replyToCopy };
        targetDay = utcDayLabel(comment.replyToCopy.created_at);
      } else {
        result.skipped += 1;
        continue;
      }
      const name = realDisplayValue(comment.author.name) ?? (ownName || ownHandle);
      const handle = realDisplayValue(comment.author.handle) ?? ownHandle;
      let signed: FreenetTimelineRecord | null = null;
      try {
        signed = await deps.signRecord({
          kind: 'reply',
          created_at: comment.createdAt,
          name,
          handle,
          message: body,
          parent: parentCanonical,
          reply_to_copy: parentCopy,
          ...(status.authorId !== null ? { expectedAuthorId: status.authorId } : {}),
        });
      } catch {
        signed = null;
      }
      if (signed === null) {
        result.failed += 1;
        continue;
      }
      if (existingIds.has(signed.id)) {
        result.skipped += 1;
        already.add(markerKey);
        doneIds.push(markerKey);
        continue;
      }
      let ok = false;
      try {
        ok = await deps.publishRecord(signed, targetDay);
      } catch {
        ok = false;
      }
      if (!ok) {
        result.failed += 1;
        continue;
      }
      existingIds.add(signed.id);
      already.add(markerKey);
      doneIds.push(markerKey);
      result.migrated += 1;
    }

    if (doneIds.length > 0) {
      deps.markerStore?.write({
        contractId: bucket,
        postIds: [...new Set([...already])],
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
export function retiredMigrationKey(
  retiredContractId: string,
  authorId = '',
  chunkCodeHash = '',
): string {
  return `retired:${authorId}:${chunkCodeHash}:${retiredContractId}:done`;
}

/**
 * Days of past-date chunk labels scanned on every retired migration pass.
 * 14 days = 2× the 7-day default display window (plus room for older days via
 * `extraDays`: local post dates and explicitly opened past days), keeping the
 * derived-id GET count bounded (~14 days × 9 generations) on the 60s retry
 * path instead of scanning 60 days at once.
 */
export const RETIRED_MIGRATION_LOOKBACK_DAYS = 14;

/**
 * Chunk-label candidates for dynamic retired-contract derivation: the first
 * chunk (`YYYY-MM-DD 00:00:00.000`) of every UTC day in the lookback window plus
 * any extra days (local post dates, explicitly loaded days). Rust's
 * `freenet_timeline_retired_ids_for_labels` maps each label to every retired
 * generation, including the old `T`-separated and `YYYYMMDD` parameter formats.
 */
export function retiredChunkLabelCandidates(
  nowMs: number,
  extraDays: Iterable<string> = [],
  lookbackDays: number = RETIRED_MIGRATION_LOOKBACK_DAYS,
): string[] {
  const days = new Set<string>(recentUtcDays(nowMs, lookbackDays));
  for (const day of extraDays) {
    if (isValidDayLabel(day)) days.add(day);
  }
  return [...days].map((day) => `${day} 00:00:00.000`);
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
   * This identity's current display name and handle: every record this device
   * re-signs is signed with it. v4 ids exclude the display fields, so this
   * never changes the canonical id while keeping a legacy placeholder
   * (`Kitsune-LJSV` / `@kitsune_ljsv`) out of newly migrated records.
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
  /**
   * Optional past-day current-contract reader. When provided, retired
   * records whose `created_at` day is outside the caller's default display
   * window (e.g. 8–14 days ago) are fetched too, so cross-author content
   * matching can resolve parents that live outside the 7-day window.
   */
  readExistingDayRecords?: (
    day: string,
  ) => Promise<readonly FreenetTimelineRecord[] | null>;
  publishRecord: (record: FreenetTimelineRecord, day: string) => Promise<boolean>;
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  signRecord: (
    input: SignTimelineRecordInput,
  ) => Promise<FreenetTimelineRecord | null>;
  markerStore: FreenetMigrationStore | null;
  contractId?: string;
  /** Current chunk code hash for generation-scoped markers (defaults to pin). */
  currentChunkCodeHash?: string;
  /** Candidate chunk labels for dynamic retired id derivation. */
  retiredLabelCandidates?: readonly string[];
  /** Injectable dynamic retired id resolver (defaults to the Rust command). */
  retiredIdsForLabels?: (
    labels: readonly string[],
  ) => Promise<readonly string[]>;
  /**
   * Retired ids already confirmed NotFound/empty in this session while the ring
   * was reachable: skip re-GETting them (prevents GET amplification on retry).
   * Trade-off: session-only — a device that later gains older history must
   * remount to re-check these ids, which is cheaper than re-GETting 100+
   * missing contracts on every retry.
   */
  knownEmptyRetiredIds?: ReadonlySet<string>;
  /**
   * Invoked once per pass with the retired ids observed NotFound/empty, ONLY
   * when this pass read at least one retired contract (the ring answered, so
   * the NotFound results can be trusted for the rest of the session).
   */
  recordEmptyRetiredIds?: (ids: readonly string[]) => void;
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
  /**
   * True when the current-state read failed (node not ready / peers still 0):
   * nothing was read or marked, so the caller must retry on the next sync.
   */
  existingUnavailable: boolean;
  /** True when the identity was locked: nothing was attempted, retry later. */
  locked: boolean;
  /** Retired-instance reads that failed transiently (retried on the next sync). */
  readErrors: number;
  /** True when dynamic retired-id derivation failed (retry on the next sync). */
  dynamicIdsUnavailable: boolean;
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
    existingUnavailable: false,
    locked: false,
    readErrors: 0,
    dynamicIdsUnavailable: false,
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
      result.existingUnavailable = true;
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
      result.locked = true;
      trace('home', 'freenet_migrate_retired_locked', {});
      return result;
    }
    const ownAuthorId = identity.authorId;
    const codeHash = deps.currentChunkCodeHash ?? FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH;
    // This identity's CURRENT display: own retired records may carry an old
    // placeholder name/handle (`Kitsune-LJSV`) baked in at signing time. v4 ids
    // never commit to display fields, so re-signing with the current profile
    // keeps the id byte-identical while never burning a placeholder into a
    // migrated post. Absent/invalid display keeps the record's own values.
    let ownDisplay: { name: string; handle: string } | null = null;
    try {
      ownDisplay = await deps.readOwnDisplay();
    } catch {
      ownDisplay = null;
    }
    const ownName = realDisplayValue(ownDisplay?.name);
    const ownHandle = realDisplayValue(ownDisplay?.handle);

    // Dynamic retired derivation: every target-day label (plus explicit
    // candidates) resolves old chunk generations through Rust's code-hash list.
    const labelCandidates = new Set<string>();
    for (const label of deps.retiredLabelCandidates ?? []) {
      if (isValidChunkLabel(label)) labelCandidates.add(label);
    }
    for (const record of existingRecords) {
      labelCandidates.add(`${utcDayLabel(record.created_at)} 00:00:00.000`);
    }
    let dynamicRetiredIds: string[] = [];
    if (labelCandidates.size > 0) {
      const allLabels = [...labelCandidates];
      const DYNAMIC_ID_BATCH = 512;
      const logDynamicFailure = (batchSize: number, error: unknown): void => {
        trace('home', 'freenet_migrate_retired_dynamic_ids_failed', {
          batch: batchSize,
          reason: error instanceof Error ? error.message : String(error),
        });
      };
      for (let offset = 0; offset < allLabels.length; offset += DYNAMIC_ID_BATCH) {
        const batch = allLabels.slice(offset, offset + DYNAMIC_ID_BATCH);
        try {
          let derived: readonly string[];
          if (deps.retiredIdsForLabels !== undefined) {
            derived = await deps.retiredIdsForLabels(batch);
          } else {
            const resolved = await resolveRetiredTimelineContractIdsForLabels(batch);
            if (!resolved.ok) {
              result.dynamicIdsUnavailable = true;
              logDynamicFailure(batch.length, new Error('retired ids command failed'));
              continue;
            }
            derived = resolved.ids;
          }
          for (const id of derived) {
            if (typeof id === 'string' && id.length > 0) dynamicRetiredIds.push(id);
          }
        } catch (error) {
          result.dynamicIdsUnavailable = true;
          logDynamicFailure(batch.length, error);
        }
      }
      dynamicRetiredIds = [...new Set(dynamicRetiredIds)];
    }
    const allRetiredIds = [
      ...new Set([...deps.retiredContractIds, ...dynamicRetiredIds]),
    ];

    /* ---- read every not-yet-done retired instance ---- */
    const chunkSources: ChunkSource[] = [];
    const legacySources: LegacySource[] = [];
    const readableContracts: string[] = [];
    const failedContracts = new Set<string>();
    const knownEmpty = deps.knownEmptyRetiredIds;
    const emptyRetiredIds: string[] = [];

    for (const retiredId of allRetiredIds) {
      if (already.has(retiredMigrationKey(retiredId, ownAuthorId, codeHash))) continue;
      if (knownEmpty?.has(retiredId) === true) continue;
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
        if (read.kind === 'empty') {
          emptyRetiredIds.push(retiredId);
        } else {
          result.readErrors += 1;
          trace('home', 'freenet_migrate_retired_read_failed', {
            retiredContractId: retiredId,
            reason: read.reason ?? 'unknown',
          });
        }
        continue;
      }
      if (read.bytes.length === 0) {
        result.skipped += 1;
        emptyRetiredIds.push(retiredId);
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

    if (result.contractsRead > 0 && emptyRetiredIds.length > 0) {
      deps.recordEmptyRetiredIds?.(emptyRetiredIds);
    }

    result.recordsRead = chunkSources.length + legacySources.length;

    // Optionally extend the current-state view with past days referenced by
    // retired records (outside the 7-day display window) before content
    // matching, so migrated cross-author parents are still found.
    const existingRecordList: FreenetTimelineRecord[] = [...existingRecords];
    if (deps.readExistingDayRecords !== undefined && chunkSources.length > 0) {
      const coveredDays = new Set(
        existingRecordList.map((record) => utcDayLabel(record.created_at)),
      );
      const neededDays = new Set<string>();
      for (const source of chunkSources) {
        neededDays.add(utcDayLabel(source.record.created_at));
      }
      for (const day of neededDays) {
        if (coveredDays.has(day)) continue;
        let dayRecords: readonly FreenetTimelineRecord[] | null = null;
        try {
          dayRecords = await deps.readExistingDayRecords(day);
        } catch {
          dayRecords = null;
        }
        if (dayRecords === null) continue;
        for (const record of dayRecords) {
          if (existingIds.has(record.id)) continue;
          existingIds.add(record.id);
          existingRecordList.push(record);
        }
      }
    }

    /* ---- classify chunk records ---- */
    const dayById = new Map<string, string>();
    const recordsById = new Map<string, FreenetTimelineRecord>();
    const oldToNew = new Map<string, string>();
    const needsResign = new Set<string>();
    const plans: RetiredPlan[] = [];
    const resignQueue: ChunkSource[] = [];
    const validQueue: ChunkSource[] = [];

    // Only root posts seed `dayById`. Replies are resolved by following parent
    // links back to the root post's UTC day (never the reply's own created_at
    // day), so a reply whose created_at crosses UTC midnight still lands on
    // its root post's day.
    for (const record of existingRecordList) {
      recordsById.set(record.id, record);
      if (record.kind === 'post' && record.parent === null) {
        dayById.set(record.id, utcDayLabel(record.created_at));
      }
    }
    for (const source of chunkSources) {
      const { record } = source;
      recordsById.set(record.id, record);
      if (record.kind === 'post' && record.parent === null) {
        dayById.set(record.id, utcDayLabel(record.created_at));
      }
    }

    const resolveDay = (
      record: FreenetTimelineRecord,
      seen: Set<string> = new Set(),
    ): string | null => {
      if (record.kind === 'post' || record.parent === null) {
        return utcDayLabel(record.created_at);
      }
      if (seen.has(record.id)) return null;
      seen.add(record.id);
      const mapped = oldToNew.get(record.parent) ?? record.parent;
      const known = dayById.get(mapped) ?? dayById.get(record.parent);
      if (known !== undefined) return known;
      const parentRecord =
        recordsById.get(mapped) ?? recordsById.get(record.parent);
      if (parentRecord !== undefined) {
        const parentDay = resolveDay(parentRecord, seen);
        if (parentDay !== null) {
          dayById.set(mapped, parentDay);
          dayById.set(record.parent, parentDay);
          return parentDay;
        }
      }
      return null;
    };

    for (const source of chunkSources) {
      const { record } = source;
      if (existingIds.has(record.id)) {
        result.skipped += 1;
        continue;
      }
      let valid = false;
      try {
        valid = await deps.isRecordValid(record);
      } catch {
        valid = false;
      }
      // Even when valid under the current rules, an OWN record whose signed
      // display is still a legacy placeholder (`Kitsune-LJSV`) is re-signed
      // with the current display instead of republished verbatim (v4 id is
      // unchanged because display fields are excluded from the id).
      const ownPlaceholder =
        record.author === ownAuthorId && hasPlaceholderDisplay(record.name, record.handle);
      if (valid && !ownPlaceholder) {
        validQueue.push(source);
        continue;
      }
      needsResign.add(record.id);
      resignQueue.push(source);
    }

    // Two old blocks can share the same immutable logical content for this
    // identity (e.g. one signed while the name was still the placeholder
    // `Kitsune-LJSV`). They collapse to ONE v4 id, so the first candidate in
    // line wins: put non-placeholder display first so the placeholder can
    // never be the one published.
    resignQueue.sort(
      (a, b) =>
        Number(hasPlaceholderDisplay(a.record.name, a.record.handle)) -
        Number(hasPlaceholderDisplay(b.record.name, b.record.handle)),
    );

    // Forward-compatible parent resolution across authors: v4 record ids are
    // derived only from immutable logical content, so when another author's
    // device has already migrated an old record into the current contract we
    // can map its old id to the existing v4 id without that author's secret
    // key. Keys mirror the Rust `canonical_record_id` exactly: post/reply use
    // (kind, author, parent, created_at, message); like/delete/purge use only
    // (kind, author, parent) — their id does not commit to created_at or
    // message. Display fields are excluded so renamed records still match.
    // Repeat to a fixpoint so reply chains resolve transitively.
    const contentKey = (
      kind: string,
      author: string,
      parent: string | null,
      createdAt: number,
      message: string,
    ): string => {
      if (kind === 'post' || kind === 'reply') {
        return `${kind}\u0000${author}\u0000${parent ?? ''}\u0000${createdAt}\u0000${message}`;
      }
      return `${kind}\u0000${author}\u0000${parent ?? ''}`;
    };
    const existingByContent = new Map<string, FreenetTimelineRecord>();
    for (const record of existingRecordList) {
      existingByContent.set(
        contentKey(
          record.kind,
          record.author,
          record.parent,
          record.created_at,
          record.message,
        ),
        record,
      );
    }
    let matchedExisting = true;
    while (matchedExisting) {
      matchedExisting = false;
      for (const source of chunkSources) {
        const { record } = source;
        if (oldToNew.has(record.id) || existingIds.has(record.id)) continue;
        let mappedParent: string | null = null;
        if (record.parent !== null) {
          const mapped = oldToNew.get(record.parent);
          if (mapped !== undefined) mappedParent = mapped;
          else if (!needsResign.has(record.parent)) mappedParent = record.parent;
          else continue;
        }
        const existing = existingByContent.get(
          contentKey(
            record.kind,
            record.author,
            mappedParent,
            record.created_at,
            record.message,
          ),
        );
        if (existing !== undefined) {
          oldToNew.set(record.id, existing.id);
          matchedExisting = true;
        }
      }
    }

    const resign = async (
      record: FreenetTimelineRecord,
      parentOut: string | null,
    ): Promise<FreenetTimelineRecord | null> => {
      // v4 ids are immutable LOGICAL ids (kind/author/parent/created_at/message
      // only; display fields are excluded), so signing with this identity's
      // current name/handle keeps the id byte-identical and stops a legacy
      // placeholder (`Kitsune-LJSV`) from being burned into the migrated post.
      const base = {
        created_at: record.created_at,
        name: ownName ?? record.name,
        handle: ownHandle ?? record.handle,
        expectedAuthorId: ownAuthorId,
        ...(record.comments_enabled !== undefined && record.comments_enabled !== null
          ? { commentsEnabled: record.comments_enabled }
          : {}),
        ...(record.extra !== undefined && record.extra !== null
          ? { extra: record.extra }
          : {}),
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
          if (oldToNew.has(record.id)) {
            // Another author's device already migrated this record into the
            // current contract (content-matched above): nothing to re-sign
            // and nothing lost.
            result.skipped += 1;
            continue;
          }
          result.lostOtherAuthors += 1;
          result.skipped += 1;
          // Other-author invalid records cannot be re-signed by this device
          // (no secret key): count/trace only. Their own author's device
          // migrates them independently via the author-scoped marker, so this
          // must NOT keep this author's retired contract permanently undone.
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
        const day = resolveDay(record);
        if (day === null) {
          result.failed += 1;
          failedContracts.add(source.contractId);
          continue;
        }
        dayById.set(signed.id, day);
        dayById.set(record.id, day);
        if (existingIds.has(signed.id)) {
          // Canonical id already lives in the current contract state.
          result.skipped += 1;
          progressed = true;
          continue;
        }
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

    // Valid records whose parent was re-signed must not be republished
    // verbatim with the stale parent id: remap own records to the new parent
    // (reply_to_copy.id included); trace other authors that cannot re-sign.
    let pendingValid = validQueue;
    let validProgressed = true;
    while (validProgressed && pendingValid.length > 0) {
      validProgressed = false;
      const pendingIds = new Set(pendingValid.map((source) => source.record.id));
      const next: ChunkSource[] = [];
      for (const source of pendingValid) {
        const { record } = source;
        const parent = record.parent;
        const remappedParent = parent !== null ? oldToNew.get(parent) : undefined;
        if (remappedParent !== undefined) {
          if (record.author !== ownAuthorId) {
            trace('home', 'freenet_migrate_retired_parent_remap_other_author', {
              retiredContractId: source.contractId,
              wireId: record.id,
              kind: record.kind,
              parent,
            });
            const day = resolveDay(record);
            if (day === null) {
              result.failed += 1;
              failedContracts.add(source.contractId);
            } else {
              plans.push({ contractId: source.contractId, record, day, mode: 'verbatim' });
            }
            validProgressed = true;
            continue;
          }
          const signed = await resign(record, remappedParent);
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
          const day = resolveDay(record);
          if (day === null) {
            result.failed += 1;
            failedContracts.add(source.contractId);
            continue;
          }
          dayById.set(signed.id, day);
          dayById.set(record.id, day);
          if (existingIds.has(signed.id)) {
            result.skipped += 1;
            validProgressed = true;
            continue;
          }
          plans.push({ contractId: source.contractId, record: signed, day, mode: 'resigned' });
          validProgressed = true;
          continue;
        }
        if (parent !== null && pendingIds.has(parent)) {
          // Wait for the parent's remap decision first.
          next.push(source);
          continue;
        }
        const day = resolveDay(record);
        if (day === null) {
          // Unresolved parent: never fall back to the operation day.
          result.failed += 1;
          failedContracts.add(source.contractId);
          continue;
        }
        if (record.kind === 'post') dayById.set(record.id, day);
        plans.push({ contractId: source.contractId, record, day, mode: 'verbatim' });
        validProgressed = true;
      }
      if (!validProgressed && next.length > 0) {
        for (const source of next) {
          const day = resolveDay(source.record);
          if (day === null) {
            result.failed += 1;
            failedContracts.add(source.contractId);
          } else {
            plans.push({
              contractId: source.contractId,
              record: source.record,
              day,
              mode: 'verbatim',
            });
          }
        }
        break;
      }
      pendingValid = next;
    }

    /* ---- legacy flat posts (old wire domain → always re-signed, own only) ---- */
    const legacyById = new Map<string, FreenetPost>();
    for (const source of legacySources) legacyById.set(source.post.id, source.post);
    for (const source of legacySources) {
      const post = source.post;
      if (post.author !== ownAuthorId) {
        result.lostOtherAuthors += 1;
        result.skipped += 1;
        // Unmigrated other-author record is their own device's responsibility
        // (author-scoped marker): count/trace only, never block done here.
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
            // Own reply with an unresolved parent: retry later, never mark done.
            result.failed += 1;
            failedContracts.add(source.contractId);
            continue;
          }
          signed = await deps.signRecord({
            kind: 'reply',
            created_at: post.created_at,
            name: ownName ?? post.handle,
            handle: ownHandle ?? post.handle,
            message: post.message,
            parent: post.parent,
            reply_to_copy: {
              id: parentPost.id,
              author: parentPost.author,
              name: parentPost.handle,
              handle: parentPost.handle,
              message: parentPost.message,
              created_at: parentPost.created_at,
            },
            expectedAuthorId: ownAuthorId,
          });
        } else {
          signed = await deps.signRecord({
            kind: 'post',
            created_at: post.created_at,
            name: ownName ?? post.handle,
            handle: ownHandle ?? post.handle,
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
      const key = retiredMigrationKey(retiredId, ownAuthorId, codeHash);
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
