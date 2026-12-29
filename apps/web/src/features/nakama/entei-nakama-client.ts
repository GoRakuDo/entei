/**
 * entei-nakama-client — thin, typed IPC client for `tauri-plugin-entei-nakama`.
 * ---------------------------------------------------------------------------
 * Source of truth for every command name, argument name and camelCase DTO:
 * `plugins/tauri-plugin-entei-nakama/src/lib.rs` + `src/service.rs`.
 *
 * - Tauri v2 plugin commands are invoked as `plugin:entei-nakama|nakama_*`
 *   and the Rust macro accepts camelCase argument keys (`parentPostId`,
 *   `discordId`, `encryptedBlobB64`, `avatarWebp`, ...).
 * - Security (Rule #2453): the encrypted identity-backup commands, the raw
 *   WebP avatar blob read and the binary avatar publish are marked `sensitive`
 *   in `NAKAMA_COMMAND_CONTRACT` and go through the raw Tauri `invoke`
 *   directly — never `tracedInvoke` — so no secret/blob payload reaches the
 *   trace journal.
 * - Outside Tauri (plain browser dev / unit tests) every call is a safe no-op
 *   or failure: permission-free reads return `null`/`[]`, event subscriptions
 *   return a no-op unsubscribe.
 * - Raw avatar WebP reads fail closed: a rejected/malformed blob silently
 *   becomes "avatar none" so the UI never crashes.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';

/** Event broadcast when a new/updated file arrives or a peer sync delivers data. */
export const NAKAMA_EVENT_UPDATED = 'entei-nakama:updated';
/** Event broadcast when an Owner MasterControl physically erases dropped files. */
export const NAKAMA_EVENT_MASTER_DROP = 'entei-nakama:master-drop';

/* ------------------------------------------------------------------------ */
/* camelCase DTOs (mirror lib.rs + service.rs byte-for-byte)                 */
/* ------------------------------------------------------------------------ */

export interface BlobPayload {
  hash: string;
  byteLen: number;
  dataBase64: string;
}

export interface PublishedFileView {
  id: string;
  schemaVersion: number;
  caseId: string;
  binderId: string | null;
  kind: string;
  policy: string;
  authorId: string;
  parentId: string | null;
  createdAtMs: number;
  version: number;
  body: unknown;
  blobHash: string | null;
}

export interface MasterDropReport {
  version: number;
  removedFiles: number;
  removedBlobs: number;
  removedOutbox: number;
  compactionWarning: string | null;
}

export interface SyncReportView {
  peerId: string;
  masterControlVersion: number;
  casesReceived: number;
  bindersReceived: number;
  filesReceived: number;
  blobsReceived: number;
  casesSent: number;
  bindersSent: number;
  filesSent: number;
  blobsSent: number;
}

export interface NakamaUpdatedEvent {
  event: string;
  fileId: string | null;
  fileKind: string | null;
  outcome: string | null;
  peerId: string | null;
  filesReceived: number | null;
  blobsReceived: number | null;
  version: number | null;
  removedFiles: number | null;
  removedBlobs: number | null;
}

export interface NakamaMasterDropEvent {
  version: number;
  removedFiles: number;
  removedBlobs: number;
}

export interface ProfileView {
  authorId: string;
  displayName: string;
  handle: string;
  bio: string;
  blobHash: string | null;
  version: number;
  updatedAtMs: number;
}

export interface CommentView {
  id: string;
  postId: string;
  authorId: string;
  author: ProfileView;
  message: string;
  replyToCopy: string;
  createdAtMs: number;
}

export interface PostView {
  id: string;
  caseId: string;
  binderId: string | null;
  authorId: string;
  author: ProfileView;
  message: string;
  commentsEnabled: boolean;
  createdAtMs: number;
  likeCount: number;
  likedByMe: boolean;
  comments: CommentView[];
}

export interface FeedView {
  generatedAtMs: number;
  days: number;
  posts: PostView[];
}

export interface IdentityBackupView {
  discordId: string;
  encryptedBlobB64: string;
  version: number;
  updatedAtMs: number;
}

/**
 * Three-way Discord-keyed identity backup lookup result.
 * `none` is only returned when the lookup actually succeeded and no backup
 * exists; any IPC/parse failure is `error` so callers never misread an
 * unreachable device as "no backup" (which would mint a second account).
 */
export type NakamaBackupFetchResult =
  | { status: 'found'; backup: IdentityBackupView }
  | { status: 'none' }
  | { status: 'error'; reason: string };

export interface NakamaStatus {
  networkId: string;
  role: string;
  authorId: string;
  ownerRootAuthorId: string;
  endpointId: string;
  knownPeerCount: number;
  masterControlVersion: number;
  storageUsageBytes: number;
}

/* ------------------------------------------------------------------------ */
/* Command argument shapes (camelCase, Option<T> => optional)                */
/* ------------------------------------------------------------------------ */

export interface NakamaStatusArgs {
  /** No parameters. */
}

export interface NakamaListTimelineArgs {
  days?: number;
  limit?: number;
}

export interface NakamaPublishPostArgs {
  message: string;
  commentsEnabled?: boolean;
}

export interface NakamaPublishCommentArgs {
  parentPostId: string;
  message: string;
  replyToCopy?: string;
}

export interface NakamaToggleLikeArgs {
  targetId: string;
}

export interface NakamaGetProfileArgs {
  authorId?: string;
}

export interface NakamaPublishProfileArgs {
  displayName: string;
  handle: string;
  bio?: string;
  avatarWebp?: number[];
}

export interface NakamaGetBlobArgs {
  hash: string;
}

export interface NakamaMasterDropArgs {
  scope: 'file' | 'binder' | 'author';
  target: string;
}

export interface NakamaBackupExportPublishArgs {
  discordId: string;
  encryptedBlobB64: string;
}

export interface NakamaBackupFetchArgs {
  discordId: string;
}

export interface NakamaSyncNowArgs {
  /** No parameters. */
}

/* ------------------------------------------------------------------------ */
/* Command contract (verified 1:1 against Rust by the build gate)            */
/* ------------------------------------------------------------------------ */

export const NAKAMA_COMMAND_CONTRACT = {
  nakama_status: { command: 'plugin:entei-nakama|nakama_status', args: 'NakamaStatusArgs' },
  nakama_list_timeline: { command: 'plugin:entei-nakama|nakama_list_timeline', args: 'NakamaListTimelineArgs' },
  nakama_publish_post: { command: 'plugin:entei-nakama|nakama_publish_post', args: 'NakamaPublishPostArgs' },
  nakama_publish_comment: { command: 'plugin:entei-nakama|nakama_publish_comment', args: 'NakamaPublishCommentArgs' },
  nakama_toggle_like: { command: 'plugin:entei-nakama|nakama_toggle_like', args: 'NakamaToggleLikeArgs' },
  nakama_get_profile: { command: 'plugin:entei-nakama|nakama_get_profile', args: 'NakamaGetProfileArgs' },
  nakama_publish_profile: { command: 'plugin:entei-nakama|nakama_publish_profile', args: 'NakamaPublishProfileArgs', sensitive: true },
  nakama_get_blob: { command: 'plugin:entei-nakama|nakama_get_blob', args: 'NakamaGetBlobArgs', sensitive: true },
  nakama_master_drop: { command: 'plugin:entei-nakama|nakama_master_drop', args: 'NakamaMasterDropArgs' },
  nakama_backup_export_publish: { command: 'plugin:entei-nakama|nakama_backup_export_publish', args: 'NakamaBackupExportPublishArgs', sensitive: true },
  nakama_backup_fetch: { command: 'plugin:entei-nakama|nakama_backup_fetch', args: 'NakamaBackupFetchArgs', sensitive: true },
  nakama_sync_now: { command: 'plugin:entei-nakama|nakama_sync_now', args: 'NakamaSyncNowArgs' },
} as const;

export type NakamaCommandKey = keyof typeof NAKAMA_COMMAND_CONTRACT;

/** True when the Tauri runtime is present (Android included). */
export function nakamaRuntimeAvailable(): boolean {
  return isTauri();
}

function definedArgs(args: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([, value]) => value !== undefined),
  );
}

async function callCommand(
  key: NakamaCommandKey,
  args: object = {},
): Promise<unknown> {
  if (!nakamaRuntimeAvailable()) throw new Error('tauri runtime unavailable');
  const entry = NAKAMA_COMMAND_CONTRACT[key];
  const payload = definedArgs(args);
  if ('sensitive' in entry && entry.sensitive === true) {
    // Raw invoke: no trace journal entry for secret / blob payloads.
    return invoke(entry.command, payload);
  }
  return tracedInvoke(entry.command, payload);
}

/* ------------------------------------------------------------------------ */
/* Defensive reply parsers                                                   */
/* ------------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseProfile(raw: unknown): ProfileView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.authorId !== 'string') return null;
  return {
    authorId: raw.authorId,
    displayName: str(raw.displayName),
    handle: str(raw.handle),
    bio: str(raw.bio),
    blobHash: nullableStr(raw.blobHash),
    version: num(raw.version),
    updatedAtMs: num(raw.updatedAtMs),
  };
}

function parseComment(raw: unknown): CommentView | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  const author = parseProfile(raw.author);
  if (author === null) return null;
  return {
    id: raw.id,
    postId: str(raw.postId),
    authorId: str(raw.authorId),
    author,
    message: str(raw.message),
    replyToCopy: str(raw.replyToCopy),
    createdAtMs: num(raw.createdAtMs),
  };
}

function parsePost(raw: unknown): PostView | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  const author = parseProfile(raw.author);
  if (author === null) return null;
  const comments: CommentView[] = [];
  if (Array.isArray(raw.comments)) {
    for (const item of raw.comments) {
      const comment = parseComment(item);
      if (comment !== null) comments.push(comment);
    }
  }
  return {
    id: raw.id,
    caseId: str(raw.caseId),
    binderId: nullableStr(raw.binderId),
    authorId: str(raw.authorId),
    author,
    message: str(raw.message),
    commentsEnabled: raw.commentsEnabled !== false,
    createdAtMs: num(raw.createdAtMs),
    likeCount: num(raw.likeCount),
    likedByMe: raw.likedByMe === true,
    comments,
  };
}

export function parseNakamaFeedView(raw: unknown): FeedView | null {
  if (!isRecord(raw) || !Array.isArray(raw.posts)) return null;
  const posts: PostView[] = [];
  for (const item of raw.posts) {
    const post = parsePost(item);
    if (post !== null) posts.push(post);
  }
  return {
    generatedAtMs: num(raw.generatedAtMs),
    days: num(raw.days),
    posts,
  };
}

export function parsePublishedFileView(raw: unknown): PublishedFileView | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  return {
    id: raw.id,
    schemaVersion: num(raw.schemaVersion),
    caseId: str(raw.caseId),
    binderId: nullableStr(raw.binderId),
    kind: str(raw.kind),
    policy: str(raw.policy),
    authorId: str(raw.authorId),
    parentId: nullableStr(raw.parentId),
    createdAtMs: num(raw.createdAtMs),
    version: num(raw.version),
    body: raw.body,
    blobHash: nullableStr(raw.blobHash),
  };
}

function parseMasterDropReport(raw: unknown): MasterDropReport {
  const value = isRecord(raw) ? raw : {};
  return {
    version: num(value.version),
    removedFiles: num(value.removedFiles),
    removedBlobs: num(value.removedBlobs),
    removedOutbox: num(value.removedOutbox),
    compactionWarning: nullableStr(value.compactionWarning),
  };
}

function parseSyncReports(raw: unknown): SyncReportView[] {
  if (!Array.isArray(raw)) return [];
  const out: SyncReportView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.peerId !== 'string') continue;
    out.push({
      peerId: item.peerId,
      masterControlVersion: num(item.masterControlVersion),
      casesReceived: num(item.casesReceived),
      bindersReceived: num(item.bindersReceived),
      filesReceived: num(item.filesReceived),
      blobsReceived: num(item.blobsReceived),
      casesSent: num(item.casesSent),
      bindersSent: num(item.bindersSent),
      filesSent: num(item.filesSent),
      blobsSent: num(item.blobsSent),
    });
  }
  return out;
}

function parseStatus(raw: unknown): NakamaStatus | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.networkId !== 'string' || typeof raw.authorId !== 'string') return null;
  return {
    networkId: raw.networkId,
    role: str(raw.role),
    authorId: raw.authorId,
    ownerRootAuthorId: str(raw.ownerRootAuthorId),
    endpointId: str(raw.endpointId),
    knownPeerCount: num(raw.knownPeerCount),
    masterControlVersion: num(raw.masterControlVersion),
    storageUsageBytes: num(raw.storageUsageBytes),
  };
}

function parseIdentityBackup(raw: unknown): IdentityBackupView | null {
  if (!isRecord(raw) || typeof raw.discordId !== 'string') return null;
  if (typeof raw.encryptedBlobB64 !== 'string') return null;
  return {
    discordId: raw.discordId,
    encryptedBlobB64: raw.encryptedBlobB64,
    version: num(raw.version),
    updatedAtMs: num(raw.updatedAtMs),
  };
}

function parseBlobPayload(raw: unknown): BlobPayload | null {
  if (!isRecord(raw) || typeof raw.hash !== 'string') return null;
  if (typeof raw.dataBase64 !== 'string') return null;
  return {
    hash: raw.hash,
    byteLen: num(raw.byteLen),
    dataBase64: raw.dataBase64,
  };
}

function parsePublishedOrThrow(raw: unknown, command: string): PublishedFileView {
  const parsed = parsePublishedFileView(raw);
  if (parsed === null) throw new Error(`${command} returned an invalid reply`);
  return parsed;
}

/* ------------------------------------------------------------------------ */
/* The 12 IPC commands                                                       */
/* ------------------------------------------------------------------------ */

/** `nakama_status` — connection / storage summary. `null` when unavailable. */
export async function nakamaStatus(): Promise<NakamaStatus | null> {
  if (!nakamaRuntimeAvailable()) return null;
  try {
    return parseStatus(await callCommand('nakama_status'));
  } catch {
    return null;
  }
}

/** `nakama_list_timeline` — resolved feed with latest profiles. `null` on failure. */
export async function nakamaListTimeline(
  args: NakamaListTimelineArgs = {},
): Promise<FeedView | null> {
  if (!nakamaRuntimeAvailable()) return null;
  try {
    return parseNakamaFeedView(await callCommand('nakama_list_timeline', args));
  } catch {
    return null;
  }
}

/** `nakama_publish_post` — immutable post. Throws on failure. */
export async function nakamaPublishPost(
  args: NakamaPublishPostArgs,
): Promise<PublishedFileView> {
  const raw = await callCommand('nakama_publish_post', args);
  return parsePublishedOrThrow(raw, 'nakama_publish_post');
}

/** `nakama_publish_comment` — immutable comment on a post. Throws on failure. */
export async function nakamaPublishComment(
  args: NakamaPublishCommentArgs,
): Promise<PublishedFileView> {
  const raw = await callCommand('nakama_publish_comment', args);
  return parsePublishedOrThrow(raw, 'nakama_publish_comment');
}

/** `nakama_toggle_like` — per-(author,target) LWW like. Throws on failure. */
export async function nakamaToggleLike(
  args: NakamaToggleLikeArgs,
): Promise<PublishedFileView> {
  const raw = await callCommand('nakama_toggle_like', args);
  return parsePublishedOrThrow(raw, 'nakama_toggle_like');
}

/** `nakama_get_profile` — own (or specified) latest profile. `null` when absent. */
export async function nakamaGetProfile(
  args: NakamaGetProfileArgs = {},
): Promise<ProfileView | null> {
  if (!nakamaRuntimeAvailable()) return null;
  try {
    return parseProfile(await callCommand('nakama_get_profile', args));
  } catch {
    return null;
  }
}

/** `nakama_publish_profile` — LWW profile.core (name / @uid / bio / WebP). */
export async function nakamaPublishProfile(
  args: NakamaPublishProfileArgs,
): Promise<PublishedFileView> {
  const raw = await callCommand('nakama_publish_profile', args);
  return parsePublishedOrThrow(raw, 'nakama_publish_profile');
}

/**
 * `nakama_get_blob` — raw WebP avatar bytes. Fail-closed: any error (malformed
 * non-WebP blob rejected by Rust, IPC unavailable) resolves `null` so callers
 * fall back to "avatar none" instead of crashing the UI.
 */
export async function nakamaGetBlob(
  args: NakamaGetBlobArgs,
): Promise<BlobPayload | null> {
  if (!nakamaRuntimeAvailable()) return null;
  try {
    return parseBlobPayload(await callCommand('nakama_get_blob', args));
  } catch {
    return null;
  }
}

/** `nakama_master_drop` — Owner-only physical erasure. Throws on failure. */
export async function nakamaMasterDrop(
  args: NakamaMasterDropArgs,
): Promise<MasterDropReport> {
  return parseMasterDropReport(await callCommand('nakama_master_drop', args));
}

/** `nakama_backup_export_publish` — encrypted identity backup (sensitive). */
export async function nakamaBackupExportPublish(
  args: NakamaBackupExportPublishArgs,
): Promise<PublishedFileView> {
  const raw = await callCommand('nakama_backup_export_publish', args);
  return parsePublishedOrThrow(raw, 'nakama_backup_export_publish');
}

/** `nakama_backup_fetch` — Discord-keyed encrypted backup (sensitive, 3-way). */
export async function nakamaBackupFetch(
  args: NakamaBackupFetchArgs,
): Promise<NakamaBackupFetchResult> {
  if (!nakamaRuntimeAvailable()) {
    return { status: 'error', reason: 'tauri-runtime-unavailable' };
  }
  try {
    const raw = await callCommand('nakama_backup_fetch', args);
    if (raw === null || raw === undefined) return { status: 'none' };
    const backup = parseIdentityBackup(raw);
    if (backup === null) {
      return { status: 'error', reason: 'malformed-backup-view' };
    }
    return { status: 'found', backup };
  } catch (error) {
    return {
      status: 'error',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** `nakama_sync_now` — force one sync pass with every known peer. */
export async function nakamaSyncNow(): Promise<SyncReportView[]> {
  if (!nakamaRuntimeAvailable()) return [];
  try {
    return parseSyncReports(await callCommand('nakama_sync_now'));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------------ */
/* Live events (no-op unsubscribe outside Tauri)                             */
/* ------------------------------------------------------------------------ */

function subscribeNakamaEvent<T>(
  eventName: string,
  handler: (payload: T) => void,
): () => void {
  if (!nakamaRuntimeAvailable()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<T>(eventName, (event) => {
    if (!disposed) handler(event.payload);
  })
    .then((off) => {
      if (disposed) off();
      else unlisten = off;
    })
    .catch(() => {
      // No event bridge in this runtime: the subscription stays a no-op.
    });
  return () => {
    disposed = true;
    if (unlisten !== null) {
      unlisten();
      unlisten = null;
    }
  };
}

/** Subscribe to `entei-nakama:updated`; returns an always-safe unsubscribe. */
export function listenNakamaUpdated(
  handler: (event: NakamaUpdatedEvent) => void,
): () => void {
  return subscribeNakamaEvent(NAKAMA_EVENT_UPDATED, handler);
}

/** Subscribe to `entei-nakama:master-drop`; returns an always-safe unsubscribe. */
export function listenNakamaMasterDrop(
  handler: (event: NakamaMasterDropEvent) => void,
): () => void {
  return subscribeNakamaEvent(NAKAMA_EVENT_MASTER_DROP, handler);
}

/* ------------------------------------------------------------------------ */
/* Raw WebP avatar cache (memory only, fail-closed)                          */
/* ------------------------------------------------------------------------ */

const MAX_AVATAR_CACHE = 128;
const avatarCache = new Map<string, string>();
const avatarInFlight = new Map<string, Promise<string>>();

function rememberAvatar(hash: string, dataUrl: string): void {
  if (avatarCache.size >= MAX_AVATAR_CACHE) {
    const oldest = avatarCache.keys().next().value;
    if (oldest !== undefined) avatarCache.delete(oldest);
  }
  avatarCache.set(hash, dataUrl);
}

/** Synchronous cached avatar data URL (`''` when absent/failed). */
export function getCachedNakamaAvatar(hash: string | null | undefined): string {
  if (typeof hash !== 'string' || hash.length === 0) return '';
  return avatarCache.get(hash) ?? '';
}

/**
 * Resolve one avatar hash to `data:image/webp;base64,...` (cached in memory).
 * Any failure (unavailable runtime, invalid WebP rejected by Rust) resolves
 * `''` — the UI shows "avatar none" and never crashes.
 */
export async function resolveNakamaAvatar(
  hash: string | null | undefined,
): Promise<string> {
  if (typeof hash !== 'string' || hash.length === 0) return '';
  const cached = avatarCache.get(hash);
  if (cached !== undefined) return cached;
  const pending = avatarInFlight.get(hash);
  if (pending !== undefined) return pending;
  const promise = (async () => {
    const payload = await nakamaGetBlob({ hash });
    const dataUrl =
      payload !== null && payload.dataBase64.length > 0
        ? `data:image/webp;base64,${payload.dataBase64}`
        : '';
    rememberAvatar(hash, dataUrl);
    return dataUrl;
  })()
    .catch(() => {
      rememberAvatar(hash, '');
      return '';
    })
    .finally(() => {
      avatarInFlight.delete(hash);
    });
  avatarInFlight.set(hash, promise);
  return promise;
}

/**
 * Fetch every uncached avatar hash in parallel. Returns `true` when at least
 * one new avatar landed in the cache (caller re-maps the feed once).
 */
export async function prefetchNakamaAvatars(
  hashes: Iterable<string | null | undefined>,
): Promise<boolean> {
  const missing = new Set<string>();
  for (const hash of hashes) {
    if (typeof hash !== 'string' || hash.length === 0) continue;
    if (!avatarCache.has(hash)) missing.add(hash);
  }
  if (missing.size === 0) return false;
  const resolved = await Promise.all([...missing].map((hash) => resolveNakamaAvatar(hash)));
  return resolved.some((url) => url.length > 0);
}

/** Test-only hook: drop the memory avatar cache. */
export function resetNakamaAvatarCacheForTest(): void {
  avatarCache.clear();
  avatarInFlight.clear();
}
