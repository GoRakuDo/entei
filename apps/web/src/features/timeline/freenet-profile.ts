/**
 * Freenet profiles — the web half of `crates/entei-freenet-profile-contract`.
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.5.
 *
 * ## What a profile contract is
 *
 * One instance per identity: `parameters` is the owner's 32-byte identity id, so
 * the instance id is `base58(BLAKE3(code_hash ‖ parameters))` and only that key
 * can write it. The state is a single last-write-wins record whose `version`
 * must STRICTLY increase, so an older record can never be replayed over a newer
 * one.
 *
 * ## Who signs, who sends
 *
 * Rust signs (`freenet_profile_publish` → a complete signed `ProfileState`), and
 * THIS layer sends the update over the profile contract's WebSocket client. The
 * split exists so the app has one WS client implementation: the same one that
 * reads other people's profiles. Rust never talks to the node's socket, and JS
 * never builds a signing payload.
 *
 * ## What the feed shows
 *
 * A fetched profile replaces the signed `handle` in the feed; an author whose
 * profile is not cached and cannot be fetched keeps the signed `handle` they
 * put on their posts. That fallback is silent by design (no toast): a missing
 * profile is an ordinary state in a P2P network, not an error the reader can act
 * on.
 *
 * ## Cache
 *
 * `freenet_profiles` (SQLite) holds the last fetched state per author. A cached
 * row is used without a GET while it is fresh ([`FREENET_PROFILE_CACHE_TTL_MS`]),
 * and a GET that returns an older version never overwrites a newer row.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import {
  ContractKey,
  DeltaUpdate,
  DisconnectRequest,
  FreenetWsApi,
  GetRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  type ResponseHandler,
} from '@freenetorg/freenet-stdlib';

import {
  FREENET_MAX_AVATAR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_TIMELINE_CONNECT_TIMEOUT_MS,
  ensureFreenetNodeToken,
  freenetErrorReason,
  isContractMissingError,
  resolveFreenetTimelineWsUrl,
  truncateUtf8,
  utf8Length,
} from './freenet-timeline';
import { trace } from '@/features/trace/trace-logger';
import { isTauri } from '@/features/player/tauri-bridge';
import { isEb1State } from './freenet-eb1';
import {
  isLegacyDerivedUsername,
  isPlaceholderProfileName,
  normalizeProfileUsername,
} from '@/features/player/profile/profile-store';

/** Contract cap for `display_name` (`MAX_DISPLAY_NAME_BYTES`). */
export const FREENET_PROFILE_MAX_DISPLAY_NAME_BYTES = 64;

/** Contract cap for `bio` (`MAX_BIO_BYTES`). */
export const FREENET_PROFILE_MAX_BIO_BYTES = 360;

/** Contract cap for the DECODED avatar (`MAX_AVATAR_BYTES`). */
export const FREENET_PROFILE_MAX_AVATAR_BYTES = FREENET_MAX_AVATAR_BYTES;

/** Contract cap for the base64 TEXT of an avatar (`MAX_AVATAR_B64_BYTES`). */
export const FREENET_PROFILE_MAX_AVATAR_B64_BYTES =
  Math.ceil(FREENET_PROFILE_MAX_AVATAR_BYTES / 3) * 4;

/** Contract cap for `avatar_mime` (`MAX_AVATAR_MIME_BYTES`). */
export const FREENET_PROFILE_MAX_AVATAR_MIME_BYTES = 64;

/** The ONLY MIME types the contract accepts (`ALLOWED_AVATAR_MIMES`). */
export const FREENET_PROFILE_ALLOWED_AVATAR_MIMES: readonly string[] = [
  'image/webp',
  'image/png',
  'image/jpeg',
];

/** How long a cached profile is used without asking the node again. */
export const FREENET_PROFILE_CACHE_TTL_MS = 10 * 60 * 1000;

/** Per-request ceiling for one GET/UPDATE on the shared WS transport. */
export const FREENET_PROFILE_REQUEST_TIMEOUT_MS = 30_000;

/** A profile exactly as the contract stores it. */
export interface FreenetProfile {
  /** Monotonic revision: an update is accepted only if this strictly increases. */
  version: number;
  /** Signed display handle (`@yosia`). */
  handle: string;
  display_name: string;
  bio: string;
  /** Base64 of the avatar bytes, or `null` when the profile shares none. */
  avatar: string | null;
  avatar_mime: string;
  updated_at: number;
  /** Append-only record-id history (posts/likes/replies), default empty. */
  history: string[];
  /** Hex `VerifyingKeySet::to_bytes()`. */
  pubkey: string;
  /** Hex `SignatureSet::to_bytes()` over the canonical profile payload. */
  sig: string;
}

/** One cached profile row, as the feed needs it. */
export interface CachedFreenetProfile {
  authorId: string;
  version: number;
  handle: string;
  displayName: string;
  /**
   * Optional cached content fields, used to detect a same-version conflict
   * (two devices publishing the same version: the contract keeps one, and the
   * loser's cache holds the other). Absent when the caller only carries the
   * display projection.
   */
  bio?: string;
  avatarMime?: string;
  /** Epoch ms when the row was written. */
  fetchedAt: number;
}

/** The two display fields a post shows for its author. */
export interface ProfileDisplay {
  name: string;
  handle: string;
}

const textDecoder = new TextDecoder();

function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

/** Empty bytes or the JSON literal `null`: the contract's "unpublished" state. */
export function isEmptyFreenetProfileState(
  bytes: number[] | Uint8Array | null | undefined,
): boolean {
  const text = decodeBytes(bytes).trim();
  return text.length === 0 || text === 'null';
}

function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

/** Contract `u64`: a finite non-negative integer (serde rejects floats/negatives). */
function isUnsignedInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Decoded byte length of strict canonical base64 text, or `null` when the text
 * is malformed/non-canonical. Mirrors the contract's `base64_decode` byte for
 * byte (length % 4, at most 2 padding chars, alphabet, zero spare bits).
 */
function canonicalBase64Bytes(text: string): number | null {
  if (text.length === 0 || text.length % 4 !== 0) return null;
  let padding = 0;
  for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 0x3d; i -= 1) {
    padding += 1;
  }
  if (padding > 2) return null;
  const bodyLength = text.length - padding;
  let acc = 0;
  let bits = 0;
  let outBytes = 0;
  for (let i = 0; i < bodyLength; i += 1) {
    const value = BASE64_ALPHABET.indexOf(text[i] as string);
    if (value < 0) return null;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      outBytes += 1;
      acc &= (1 << bits) - 1;
    }
  }
  // A padded group leaves 2 or 4 spare bits; they must be zero (canonical).
  const expectedRemainder = (bodyLength * 6) % 8;
  if (bits !== expectedRemainder || acc !== 0) return null;
  return outBytes;
}

/**
 * Validate an avatar pair with the exact rules of the contract's
 * `decode_and_validate_avatar`: `null` requires an empty MIME, `Some("")` is
 * invalid, and a non-null avatar needs an allowlisted MIME plus canonical
 * base64 within the 64 KiB decoded cap.
 */
function avatarPairIsValid(avatar: string | null, avatarMime: string): boolean {
  if (utf8Length(avatarMime) > FREENET_PROFILE_MAX_AVATAR_MIME_BYTES) return false;
  if (avatar === null) return avatarMime.length === 0;
  if (avatar.length === 0) return false;
  if (!FREENET_PROFILE_ALLOWED_AVATAR_MIMES.includes(avatarMime)) return false;
  if (utf8Length(avatar) > FREENET_PROFILE_MAX_AVATAR_B64_BYTES) return false;
  const bytes = canonicalBase64Bytes(avatar);
  return bytes !== null && bytes > 0 && bytes <= FREENET_PROFILE_MAX_AVATAR_BYTES;
}

/**
 * Narrow one wire profile; `null` when a field is missing or out of bounds.
 *
 * Fail-closed, like the timeline parser: a record the contract would reject is
 * dropped rather than displayed, because showing it would attribute a name to an
 * identity that never signed it.
 */
export function parseFreenetProfile(raw: unknown): FreenetProfile | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const { version, handle, display_name, bio, avatar, avatar_mime, updated_at, pubkey, sig } =
    record;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return null;
  }
  if (typeof handle !== 'string' || handle.trim().length === 0) return null;
  if (utf8Length(handle) > FREENET_MAX_HANDLE_BYTES) return null;
  if (typeof display_name !== 'string') return null;
  if (utf8Length(display_name) > FREENET_PROFILE_MAX_DISPLAY_NAME_BYTES) return null;
  if (typeof bio !== 'string' || utf8Length(bio) > FREENET_PROFILE_MAX_BIO_BYTES) {
    return null;
  }
  // Contract: `avatar` is a required `Option<String>` (`null` or a string;
  // missing is invalid), and the pair must pass strict avatar validation.
  if (avatar !== null && typeof avatar !== 'string') return null;
  if (typeof avatar_mime !== 'string') return null;
  if (!avatarPairIsValid(avatar, avatar_mime)) return null;
  // Contract `#[serde(default)]`: a record written before `updated_at` existed
  // decodes with 0, so a legacy profile must not be dropped here.
  const updatedAtOut = updated_at === undefined ? 0 : updated_at;
  if (!isUnsignedInt(updatedAtOut)) return null;
  if (typeof pubkey !== 'string' || !isLowerHex(pubkey) || pubkey.length > 128) return null;
  if (typeof sig !== 'string' || !isLowerHex(sig) || sig.length > 512) return null;
  const rawHistory = record.history;
  const history: string[] = [];
  if (rawHistory !== undefined && rawHistory !== null) {
    if (!Array.isArray(rawHistory)) return null;
    const seen = new Set<string>();
    for (const item of rawHistory) {
      if (typeof item !== 'string' || item.length === 0 || seen.has(item)) return null;
      seen.add(item);
      history.push(item);
    }
  }
  return {
    version,
    handle,
    display_name,
    bio,
    avatar,
    avatar_mime,
    updated_at: updatedAtOut,
    history,
    pubkey,
    sig,
  };
}

/**
 * Append record ids to an append-only History: keeps the existing order and
 * appends only ids not already present (contract refuses duplicates/shrinks).
 */
export function appendProfileHistory(
  current: readonly string[],
  ids: readonly string[],
): string[] {
  const out = [...current];
  const seen = new Set(current);
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * The latest known activity time: `max(profile.updated_at, latest timeline
 * record created_at)`. Either side may be missing (unknown); both missing
 * yields `null` so the caller keeps the author Active (fail-open).
 */
export function latestActivityAt(
  profileUpdatedAt: number | null | undefined,
  timelineLatestAt?: number | null,
): number | null {
  const profile =
    typeof profileUpdatedAt === 'number' && Number.isFinite(profileUpdatedAt)
      ? profileUpdatedAt
      : null;
  const timeline =
    typeof timelineLatestAt === 'number' && Number.isFinite(timelineLatestAt)
      ? timelineLatestAt
      : null;
  if (profile === null) return timeline;
  if (timeline === null) return profile;
  return Math.max(profile, timeline);
}

/**
 * A profile's last-activity time: `max(updated_at, latestTimelineRecordAt)`.
 * The optional second argument is the newest timeline record time (post /
 * reply / like) for this author; without it this is the profile clock alone.
 */
export function profileLastActiveAt(
  profile: Pick<FreenetProfile, 'updated_at'> | null | undefined,
  latestTimelineRecordAt?: number | null,
): number | null {
  if (profile === null || profile === undefined) {
    return latestActivityAt(null, latestTimelineRecordAt);
  }
  return latestActivityAt(profile.updated_at, latestTimelineRecordAt);
}

/** Dormant after 30 days without activity (docs FREENET_ACTIVITY_AND_DECAY). */
export const FREENET_AUTHOR_DORMANT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Whether an author is dormant given their profile `updated_at`. An UNKNOWN
 * last-active time (missing/failed fetch) is always Active, never dormant.
 */
export function isAuthorDormant(
  lastActiveAt: number | null | undefined,
  nowMs: number,
): boolean {
  if (lastActiveAt === null || lastActiveAt === undefined) return false;
  if (!Number.isFinite(lastActiveAt)) return false;
  if (!Number.isFinite(nowMs)) return false;
  // A future timestamp (clock skew) is clamped to `now`: never negative age.
  const effective = Math.min(lastActiveAt, nowMs);
  return nowMs - effective > FREENET_AUTHOR_DORMANT_MS;
}

/**
 * Keep every item whose author is NOT known-dormant: local rows (no authorId)
 * and authors without a fetched lastActiveAt stay Active.
 */
export function filterDormantAuthors<T extends { authorId?: string | null }>(
  items: readonly T[],
  lastActiveByAuthor: ReadonlyMap<string, number>,
  nowMs: number,
): T[] {
  return items.filter((item) => {
    const authorId = item.authorId;
    if (typeof authorId !== 'string' || authorId.length === 0) return true;
    return !isAuthorDormant(lastActiveByAuthor.get(authorId), nowMs);
  });
}

/**
 * Decode contract state bytes into a profile. Empty bytes and `null` both mean
 * "this instance has not been published to yet" — not an error.
 */
export function parseFreenetProfileState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetProfile | null {
  if (isEmptyFreenetProfileState(bytes)) return null;
  try {
    return parseFreenetProfile(JSON.parse(decodeBytes(bytes).trim()) as unknown);
  } catch {
    return null;
  }
}

/**
 * Whether the contract-held profile is the one we published: same `version`
 * and the same accepted content fields (`display_name` / `handle` / `bio` /
 * `avatar_mime` / `avatar`). A concurrent save loser or a rejected delta
 * leaves a different state behind, so this must be `false` for it.
 */
export function profileAcceptedByContract(
  stored: Pick<
    FreenetProfile,
    'version' | 'handle' | 'display_name' | 'bio' | 'avatar' | 'avatar_mime'
  >,
  expected: Pick<
    FreenetProfile,
    'version' | 'handle' | 'display_name' | 'bio' | 'avatar' | 'avatar_mime'
  >,
): boolean {
  return (
    stored.version === expected.version &&
    stored.handle === expected.handle &&
    stored.display_name === expected.display_name &&
    stored.bio === expected.bio &&
    stored.avatar === expected.avatar &&
    stored.avatar_mime === expected.avatar_mime
  );
}

function normalizeDecodedStateReply(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (Array.isArray(raw)) return textDecoder.decode(Uint8Array.from(raw as number[]));
  if (raw instanceof Uint8Array) return textDecoder.decode(raw);
  if (raw !== null && typeof raw === 'object') return JSON.stringify(raw);
  return null;
}

/**
 * Decode stored profile state bytes to JSON bytes through the contract's own
 * validator (`freenet_profile_state_decode` → `decode_and_validate_profile_state`)
 * whenever Tauri + an author id are available: signature, pubkey→parameters
 * binding, strict avatar/MIME checks and the 64 KiB cap are all enforced by the
 * contract crate itself, so JS can never drift from it.
 *
 * `null` means the bytes failed validation/decoding (fail-closed). Outside
 * Tauri (pure browser/tests) the bytes are returned unchanged for the local
 * parser. The IPC uses raw `invoke` so the avatar base64 never lands in the
 * trace journal.
 */
export async function decodeFreenetProfileStateBytes(
  bytes: number[] | Uint8Array,
  authorId?: string,
): Promise<number[] | null> {
  if (!isTauri()) return Array.from(bytes);
  try {
    const args: Record<string, unknown> = { bytes: Array.from(bytes) };
    if (typeof authorId === 'string' && authorId.length > 0) args.authorId = authorId;
    const raw = await invoke<unknown>('freenet_profile_state_decode', args);
    const text = normalizeDecodedStateReply(raw);
    if (text === null) return null;
    return Array.from(new TextEncoder().encode(text));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Display + cache rules (pure)                                             */
/* ------------------------------------------------------------------------ */

/** Legacy placeholder handles (`@kitsune_ljsv`, `kitsune-ljsv`). */
export const PLACEHOLDER_PROFILE_HANDLE_PATTERN = /^@?kitsune[-_][a-z0-9]{4,}$/i;

/**
 * True when `handle` is empty or a legacy placeholder handle (`@kitsune_xxxx`).
 * Symmetric with `isPlaceholderProfileName` (`Kitsune-XXXX`); the ONE predicate
 * for "this is not a real handle".
 */
export function isPlaceholderHandle(handle: string | null | undefined): boolean {
  const trimmed = (handle ?? '').trim();
  return trimmed.length === 0 || PLACEHOLDER_PROFILE_HANDLE_PATTERN.test(trimmed);
}

/** True when `name` is empty or a placeholder name/handle (`Kitsune-LJSV`, `@kitsune_ljsv`). */
export function isPlaceholderName(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  return isPlaceholderProfileName(trimmed) || isPlaceholderHandle(trimmed);
}

/** `@handle` → bare handle text (trimmed, leading `@` removed, case kept). */
function bareHandle(handle: string | null | undefined): string {
  return (handle ?? '').trim().replace(/^@+/, '');
}

/** `@handle` → the normalized slug stored as the local profile username. */
export function profileHandleSlug(handle: string | null | undefined): string {
  const raw = bareHandle(handle);
  if (raw.length === 0) return '';
  return normalizeProfileUsername(raw) || raw;
}

/**
 * The handle a profile publish uses.
 *
 * Priority:
 * 1. an EXPLICIT local username (not the legacy display-name-derived slug an
 *    older build produced, e.g. `Yoshia Kefasu` → `yoshia_kefasu`) — an owner
 *    rename saved locally must be published immediately, even while the cached
 *    profile contract row still holds the old handle;
 * 2. the profile contract's handle;
 * 3. the automatic profile ID (`autoUsername`).
 */
export function resolvePublishHandle(
  name: string,
  username: string,
  contractHandle: string | null,
  autoUsername: string,
): string {
  const slug = profileHandleSlug(username);
  if (slug.length > 0 && !isPlaceholderHandle(slug) && !isLegacyDerivedUsername(name, slug)) {
    return `@${slug}`;
  }
  const fromContract = bareHandle(contractHandle);
  if (fromContract.length > 0 && !isPlaceholderHandle(fromContract)) return `@${fromContract}`;
  return `@${autoUsername}`;
}

/**
 * THE single display rule for an author's name + handle: a leading `@` never
 * lands in the display name (the card and the profile screen render the name
 * and the `@handle` on two lines), and a placeholder (`Kitsune-XXXX`) or empty
 * name falls back to the bare handle username.
 */
export function normalizeProfileDisplay(
  name: string | null | undefined,
  handle: string | null | undefined,
): ProfileDisplay {
  const bare = bareHandle(handle);
  const rawName = bareHandle(name);
  const placeholderHandle = isPlaceholderHandle(bare);
  const nameOut = !isPlaceholderName(rawName)
    ? rawName
    : placeholderHandle
      ? ''
      : bare;
  return { name: nameOut, handle: placeholderHandle ? '' : `@${bare}` };
}

/** The display fields a fetched profile contributes. */
export function profileDisplayFrom(profile: FreenetProfile): ProfileDisplay {
  return normalizeProfileDisplay(profile.display_name, profile.handle);
}

/**
 * `authorId → profile` — the ONE lookup every author display goes through
 * (post cards, thread rows, profile screen). Returns the normalized display
 * for a known profile, or `null` when this author has no resolved profile yet.
 */
export function resolveAuthor(
  authorId: string | null | undefined,
  profiles: ReadonlyMap<string, ProfileDisplay>,
): ProfileDisplay | null {
  if (typeof authorId !== 'string' || authorId.length === 0) return null;
  const known = profiles.get(authorId);
  if (known === undefined) return null;
  return normalizeProfileDisplay(known.name, known.handle);
}

/**
 * What to show for one post: `resolveAuthor` for a known profile, otherwise
 * the post's own signed values normalized through the same display rule
 * (the account profile is the single source of truth; a device with an empty
 * or legacy `Kitsune-XXXX` local profile still shows the account's real name).
 */
export function postDisplay(
  post: { authorId?: string | null; authorName: string; authorHandle: string },
  profiles: ReadonlyMap<string, ProfileDisplay>,
): ProfileDisplay {
  const known = resolveAuthor(post.authorId, profiles);
  // A known profile whose handle degraded to a placeholder still keeps its
  // real name; only a fully empty profile falls back to the signed post.
  if (known !== null && (known.name.length > 0 || known.handle.length > 0)) return known;
  const handle =
    post.authorHandle.trim().length > 0 ? post.authorHandle : post.authorName;
  return normalizeProfileDisplay(post.authorName, handle);
}

/* ------------------------------------------------------------------------ */
/* Shared account-profile apply rules (hydration + person bundle)          */
/* ------------------------------------------------------------------------ */

/**
 * Whether the account profile row is NEWER than the last local avatar edit.
 *
 * Both hydration branches (adopt a shared avatar / reset to bundled when the
 * account shares none) use this single rule: while a local avatar edit is newer
 * than the fetched account row, the local picture is kept (avatar omitted from
 * the hydration update).
 */
export function accountAvatarSupersedesLocal(
  accountFetchedAt: number | undefined,
  localAvatarEditedAtMs: number,
): boolean {
  if (localAvatarEditedAtMs <= 0) return true;
  return accountFetchedAt !== undefined && accountFetchedAt > localAvatarEditedAtMs;
}

/**
 * The account display name + username every account-profile apply uses
 * (profile-contract hydration and the person bundle): a legacy placeholder
 * name or an `@handle` copied into the name is never kept — it falls back to
 * the username.
 */
export function accountProfileName(
  displayName: string,
  handle: string,
): { name: string; username: string } {
  const display = normalizeProfileDisplay(displayName, handle);
  return { name: display.name, username: profileHandleSlug(handle) };
}

/**
 * The avatar an account-profile apply should write, or `undefined` to keep the
 * local picture (one rule for both hydration branches and the person bundle).
 */
export function chooseAccountAvatar(input: {
  /** The account holds no avatar (reset to bundled when `shouldResetAvatar`). */
  hasAvatarNone: boolean;
  /** Resolved avatar data URL when the account shares one. */
  resolvedAvatar: string | null;
  accountFetchedAt: number | undefined;
  localAvatarEditedAtMs: number;
  shouldResetAvatar: boolean;
  bundledAvatar: string;
}): string | undefined {
  if (
    !accountAvatarSupersedesLocal(input.accountFetchedAt, input.localAvatarEditedAtMs)
  ) {
    return undefined;
  }
  if (input.hasAvatarNone) {
    return input.shouldResetAvatar ? input.bundledAvatar : undefined;
  }
  return input.resolvedAvatar ?? undefined;
}

/** Whether a cached row is old enough to warrant another GET. */
export function isCachedProfileStale(
  row: Pick<CachedFreenetProfile, 'fetchedAt'>,
  nowMs: number,
  ttlMs: number = FREENET_PROFILE_CACHE_TTL_MS,
): boolean {
  if (!Number.isFinite(row.fetchedAt)) return true;
  // A future timestamp (a clock that moved backwards) counts as stale rather
  // than pinning the row forever.
  const age = nowMs - row.fetchedAt;
  return age < 0 || age > ttlMs;
}

/** Whether an author needs a GET: no row, or a stale one. */
export function shouldFetchProfile(
  cached: Pick<CachedFreenetProfile, 'fetchedAt'> | null | undefined,
  nowMs: number,
  ttlMs: number = FREENET_PROFILE_CACHE_TTL_MS,
): boolean {
  if (cached === null || cached === undefined) return true;
  return isCachedProfileStale(cached, nowMs, ttlMs);
}

/**
 * The row to keep when a GET returns `fetched`: the newer version wins, and an
 * equal or older version changes nothing (the contract refuses those anyway, so
 * receiving one means the network is behind this cache).
 *
 * The row carries the DISPLAY values (docs: an empty `display_name` falls back to
 * the handle, and the handle always reads `@…`), because the cache is what the
 * feed shows on the next launch. Normalizing only on the live path would make a
 * signed-but-empty `display_name` render as a nameless card forever: the row
 * would be stored raw and an equal version never re-fetches it.
 */
export function chooseNewerProfile(
  cached: CachedFreenetProfile | null,
  fetched: FreenetProfile,
  authorId: string,
  nowMs: number,
): CachedFreenetProfile | null {
  if (cached !== null) {
    if (fetched.version < cached.version) return null;
    // Same version: normally the contract rejects a duplicate, so seeing one
    // means this cache is already at that version. WITHOUT comparing content
    // a concurrent save loser (both devices signed version N, the contract
    // kept the other one) would keep displaying and re-publishing its rejected
    // value forever. When the content differs, the CONTRACT is the authority:
    // return the fetched row so it overwrites the cache and the display heals.
    if (fetched.version === cached.version && !profileContentDiffers(cached, fetched)) {
      return null;
    }
  }
  const display = profileDisplayFrom(fetched);
  return {
    authorId,
    version: fetched.version,
    handle: display.handle,
    displayName: display.name,
    bio: fetched.bio,
    avatarMime: fetched.avatar_mime,
    fetchedAt: nowMs,
  };
}

/** Whether a fetched profile at the same version holds different content. */
function profileContentDiffers(
  cached: CachedFreenetProfile,
  fetched: FreenetProfile,
): boolean {
  const display = profileDisplayFrom(fetched);
  if (display.handle !== cached.handle || display.name !== cached.displayName) return true;
  if (cached.bio !== undefined && fetched.bio !== cached.bio) return true;
  if (cached.avatarMime !== undefined && fetched.avatar_mime !== cached.avatarMime) return true;
  return false;
}

/**
 * Resolve the display fields for a set of authors (docs §10.5).
 *
 * Order: cached rows are used immediately, only missing or stale ones cost a
 * GET, a GET never downgrades a newer cached version, and an author with neither
 * is simply absent — the caller then keeps the post's signed `handle`
 * ([`postDisplay`]).
 *
 * The ports are injected so this stays testable without a node or a database;
 * `freenet-profile-runtime.ts` supplies the real ones.
 */
export interface FeedProfileDeps {
  /** Cached rows for these authors (unknown authors are simply absent). */
  readCache: (authorIds: readonly string[]) => Promise<readonly CachedFreenetProfile[]>;
  /** `freenet_profile_contract_id` — JS cannot derive the instance id. */
  contractIdFor: (authorId: string) => Promise<string | null>;
  /** One serialized GET against the profile contract. */
  getProfile: (instanceId: string, authorId?: string) => Promise<FreenetProfile | null>;
  /** Persist a fetched row (the display values are already normalized). */
  storeProfile: (row: CachedFreenetProfile, profile: FreenetProfile) => void | Promise<void>;
  now?: () => number;
  ttlMs?: number;
}

export async function resolveFeedProfiles(
  authorIds: readonly string[],
  deps: FeedProfileDeps,
): Promise<Map<string, ProfileDisplay>> {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const display = new Map<string, ProfileDisplay>();
  const unique = [...new Set(authorIds.filter((id) => id.length > 0))];
  if (unique.length === 0) return display;

  const byAuthor = new Map<string, CachedFreenetProfile>();
  for (const row of await deps.readCache(unique)) byAuthor.set(row.authorId, row);
  // A cached row is displayed as stored: the row already holds the normalized
  // display values (see `chooseNewerProfile`), so both paths agree.
  for (const [authorId, row] of byAuthor) {
    // Normalize on read too: an older cached row may still hold a placeholder
    // name/handle (written before placeholders were filtered).
    display.set(authorId, normalizeProfileDisplay(row.displayName, row.handle));
  }

  for (const authorId of unique) {
    if (!shouldFetchProfile(byAuthor.get(authorId), nowMs, deps.ttlMs)) continue;
    const instanceId = await deps.contractIdFor(authorId);
    if (instanceId === null) continue;
    const profile = await deps.getProfile(instanceId, authorId);
    if (profile === null) continue;
    const next = chooseNewerProfile(byAuthor.get(authorId) ?? null, profile, authorId, nowMs);
    if (next === null) continue;
    display.set(authorId, profileDisplayFrom(profile));
    await deps.storeProfile(next, profile);
  }
  return display;
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

/** Outcome of one raw contract state GET (see [`FreenetProfileClient.getState`]). */
export type FreenetContractStateRead =
  | {
      ok: true;
      state: number[] | null;
      /**
       * Why `state` is `null` (unpublished): `'null-state'` = hosted and
       * literally unpublished; `'not-found'` = the node does not have the
       * instance yet (possibly just not propagated — cold start, 0 peers).
       */
      emptyReason?: 'null-state' | 'not-found';
    }
  | { ok: false; reason?: 'transport' | 'invalid' };

/**
 * Whether this device may auto-publish its local profile into an empty current
 * profile contract without an older local UID overwriting a newer remote one.
 *
 * - `'null-state'` (hosted and genuinely unpublished) → yes.
 * - `'not-found'` (may simply not have propagated yet, e.g. cold start with 0
 *   peers) → only when this device has NO cached profile history (version >= 1).
 *   Once a remote profile row exists, that newest remote state is authoritative.
 */
export function canAutoPublishIntoEmptyContract(
  read: FreenetContractStateRead,
  hasCachedRemoteProfile: boolean,
): boolean {
  if (!read.ok || read.state !== null) return false;
  if (read.emptyReason === 'null-state') return true;
  return !hasCachedRemoteProfile;
}

/** The subset of `FreenetWsApi` this client drives (injectable for tests). */
export type FreenetProfileConnection = Pick<FreenetWsApi, 'get' | 'update' | 'disconnect'>;

export type FreenetProfileConnectionFactory = (
  url: string,
  handler: ResponseHandler,
) => FreenetProfileConnection;

export interface FreenetProfileClientOptions {
  url?: string;
  createConnection?: FreenetProfileConnectionFactory;
  /** Decode stored state bytes to JSON bytes (default: strict profile decoder). */
  decodeState?: (
    bytes: number[] | Uint8Array,
    authorId?: string,
  ) => Promise<number[] | null>;
  /**
   * Route legacy (non-EB1) state bytes through `decodeState` too. Defaults to
   * `true` when no custom `decodeState` is supplied (so Tauri validates legacy
   * raw JSON with the contract's own signature/avatar rules); the person bundle
   * client overrides `decodeState` and keeps raw JSON local.
   */
  decodeAllStates?: boolean;
}

const defaultConnectionFactory: FreenetProfileConnectionFactory = (url, handler) =>
  new FreenetWsApi(new URL(url), handler, '');

/**
 * Read/write client for profile contracts.
 *
 * Same transport rules as the timeline client, minus the subscription (profiles
 * are read on demand and there is nothing to stream):
 * - every method is fail-safe (`null` / `false`, never a throw);
 * - GETs are SERIALIZED through one queue, because the stdlib carries no request
 *   id — two concurrent GETs would resolve each other's response.
 */
export class FreenetProfileClient {
  private readonly url: string;
  private readonly createConnection: FreenetProfileConnectionFactory;
  private readonly decodeState: (
    bytes: number[] | Uint8Array,
    authorId?: string,
  ) => Promise<number[] | null>;
  private readonly decodeAllStates: boolean;
  private api: FreenetProfileConnection | null = null;
  private pendingSocket: FreenetProfileConnection | null = null;
  private settleOpen: ((opened: boolean) => void) | null = null;
  private opening: Promise<FreenetProfileConnection | null> | null = null;
  /** Tail of the serialized request queue (never rejects). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: FreenetProfileClientOptions = {}) {
    this.url = options.url ?? '';
    this.createConnection = options.createConnection ?? defaultConnectionFactory;
    this.decodeState =
      options.decodeState ??
      ((bytes, authorId) => decodeFreenetProfileStateBytes(bytes, authorId));
    this.decodeAllStates = options.decodeAllStates ?? options.decodeState === undefined;
  }

  /** True once the socket is open. */
  get isConnected(): boolean {
    return this.api !== null;
  }

  private key(instanceId: string): ContractKey | null {
    try {
      const bytes = ContractKey.fromInstanceId(instanceId).bytes();
      return new ContractKey(bytes, bytes);
    } catch {
      return null;
    }
  }

  private handler(holder: {
    socket: FreenetProfileConnection | null;
    error?: string;
  }): ResponseHandler {
    // Ghost events from a socket that was already dropped must not tear down a
    // newer session (same identity rule as the timeline client).
    const isCurrent = (): boolean =>
      holder.socket === null ||
      holder.socket === this.api ||
      holder.socket === this.pendingSocket;
    return {
      onOpen: () => {
        holder.error = undefined;
        if (!isCurrent()) return;
        this.settle(true);
      },
      onClose: (code: number, reason: string) => {
        holder.error = `close ${code}${reason ? `: ${reason}` : ''}`;
        if (!isCurrent()) return;
        this.drop(holder.error);
      },
      onContractPut: () => {},
      onContractGet: () => {},
      onContractUpdate: () => {},
      onContractUpdateNotification: () => {},
      onContractNotFound: () => {},
      onDelegateResponse: () => {},
      onErr: (response) => {
        holder.error = `host error: ${freenetErrorReason(response)}`;
        if (!isCurrent()) return;
        this.drop(holder.error);
      },
    };
  }

  private settle(opened: boolean): void {
    const settle = this.settleOpen;
    this.settleOpen = null;
    settle?.(opened);
  }

  /** The node dropped us: the next call reconnects. */
  private drop(reason?: string): void {
    this.settle(false);
    const api = this.api;
    this.api = null;
    this.opening = null;
    if (api === null) return;
    trace('profile', 'freenet_ws_disconnected', {
      reason: reason ?? 'disconnected',
    });
    try {
      void api.disconnect(new DisconnectRequest()).catch(() => undefined);
    } catch {
      // Already closed.
    }
  }

  /** One connection attempt, waiting up to the timeline's timeout for OPEN. */
  private async connect(): Promise<FreenetProfileConnection | null> {
    if (this.api !== null) return this.api;
    if (this.opening !== null) return this.opening;
    const attempt = this.open();
    this.opening = attempt;
    try {
      return await attempt;
    } finally {
      if (this.opening === attempt) this.opening = null;
    }
  }

  private async open(): Promise<FreenetProfileConnection | null> {
    const startedAt = Date.now();
    await ensureFreenetNodeToken();
    const url = this.url.length > 0 ? this.url : resolveFreenetTimelineWsUrl();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let api: FreenetProfileConnection | null = null;
    let holder: { socket: FreenetProfileConnection | null; error?: string } | null = null;
    try {
      const opened = new Promise<boolean>((resolve) => {
        this.settleOpen = resolve;
      });
      holder = { socket: null };
      api = this.createConnection(url, this.handler(holder));
      holder.socket = api;
      this.pendingSocket = api;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), FREENET_TIMELINE_CONNECT_TIMEOUT_MS);
      });
      const ok = await Promise.race([opened, timeout]);
      if (!ok) {
        const reason = holder.error ?? 'connect timeout';
        try {
          void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        } catch {
          // Already closed.
        }
        trace('profile', 'freenet_ws_connect', {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return null;
      }
      this.api = api;
      trace('profile', 'freenet_ws_connect', {
        ok: true,
        ms: Date.now() - startedAt,
      });
      return api;
    } catch (error) {
      trace('profile', 'freenet_ws_connect', {
        ok: false,
        ms: Date.now() - startedAt,
        reason: freenetErrorReason(error),
      });
      return null;
    } finally {
      if (api !== null && this.pendingSocket === api) this.pendingSocket = null;
      this.settleOpen = null;
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Run one request on the serialized queue. The queue stays alive after a
   * failure so a later request still gets a turn. Every request is traced
   * (ok / ms / failure reason) so a silently swallowed failure stays visible.
   *
   * `ok: false` carries the original error so a caller can tell "contract not
   * found" (an unpublished/absent instance) from a real transport failure.
   */
  private enqueue<T>(
    op: 'get' | 'update' | 'put',
    run: (api: FreenetProfileConnection) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown; reason: string }> {
    const startedAt = Date.now();
    const step = this.queue.then(async () => {
      const api = await this.connect();
      if (api === null) {
        trace('profile', `freenet_ws_${op}`, {
          ok: false,
          ms: Date.now() - startedAt,
          reason: 'offline',
        });
        return { ok: false as const, error: null, reason: 'offline' };
      }
      try {
        const value = await this.withRequestTimeout(run(api));
        trace('profile', `freenet_ws_${op}`, {
          ok: true,
          ms: Date.now() - startedAt,
        });
        return { ok: true as const, value };
      } catch (error) {
        const reason = freenetErrorReason(error);
        trace('profile', `freenet_ws_${op}`, {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return { ok: false as const, error, reason };
      }
    });
    this.queue = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  }

  /**
   * One request must not wedge the serialized queue forever: a silent stdlib
   * promise (a node that never answers) is rejected at the request ceiling, so
   * later GETs/UPDATEs still get a turn instead of hanging for the session.
   */
  private async withRequestTimeout<T>(request: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        request,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('request timeout')),
            FREENET_PROFILE_REQUEST_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Read one contract's raw state bytes.
   *
   * `ok: false` means the GET could not be completed (offline, unreadable
   * instance id, transport failure). `ok: true` with `state: null` means the
   * node answered and the instance has no state yet (unpublished) — the
   * distinction lets a caller that must not publish on stale version knowledge
   * (the person bundle) tell "empty" from "could not read".
   *
   * `authorId` is forwarded to the strict decoder (`freenet_profile_state_decode`
   * with `{ bytes, authorId }`) so the contract crate validates the signature,
   * pubkey binding and avatar rules.
   */
  async getState(
    instanceId: string,
    authorId?: string,
  ): Promise<FreenetContractStateRead> {
    const key = this.key(instanceId);
    if (key === null) return { ok: false, reason: 'invalid' };
    const result = await this.enqueue('get', (api) =>
      api.get(new GetRequest(key, false)),
    );
    if (!result.ok) {
      // A contract the node does not host (older/never-published instance) is
      // "unpublished", not a transport failure: the retired-profile migration
      // must be able to tell it apart and not abort the whole pass. The profile
      // path keeps WHY it was empty so auto-publish can refuse to push a stale
      // local profile over a newer remote one that has not propagated yet.
      if (isContractMissingError(result.error)) {
        return this.decodeAllStates
          ? { ok: true, state: null, emptyReason: 'not-found' }
          : { ok: true, state: null };
      }
      return { ok: false, reason: 'transport' };
    }
    const state = result.value?.state;
    if (state === null || state === undefined || state.length === 0) {
      return this.decodeAllStates
        ? { ok: true, state: null, emptyReason: 'null-state' }
        : { ok: true, state: null };
    }
    // The profile contract's stored unpublished state can be literal `null`
    // bytes. Only normalize it on the default profile path (`decodeAllStates`);
    // another contract sharing this transport (the person bundle, custom
    // decoder) keeps its own raw-state semantics.
    if (this.decodeAllStates && isEmptyFreenetProfileState(state)) {
      return { ok: true, state: null, emptyReason: 'null-state' };
    }
    // Stored contract state is `b"EB1"` + brotli JSON; legacy raw JSON parses
    // locally unless the strict decoder is active. An undecodable/invalid
    // state is a failed read (`invalid`), not "unpublished".
    if (!isEb1State(state) && !this.decodeAllStates) return { ok: true, state };
    const decoded = await this.decodeState(state, authorId);
    if (decoded === null) return { ok: false, reason: 'invalid' };
    if (this.decodeAllStates && isEmptyFreenetProfileState(decoded)) {
      return { ok: true, state: null, emptyReason: 'null-state' };
    }
    return { ok: true, state: decoded };
  }

  /**
   * Send one JSON payload as a delta update WITHOUT read-back verification.
   * Only for non-profile contracts sharing this transport (the person bundle);
   * profile publishes must use [`publishState`], which verifies acceptance.
   */
  async publishRawState(instanceId: string, payloadText: string): Promise<boolean> {
    const key = this.key(instanceId);
    if (key === null) return false;
    const payload = Array.from(new TextEncoder().encode(payloadText));
    const update = new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload));
    const done = await this.enqueue('update', async (api) => {
      await api.update(new UpdateRequest(key, update));
      return true;
    });
    return done.ok && done.value === true;
  }

  /**
   * Send one signed profile payload as a delta update and VERIFY the contract
   * accepted it: the node's `update` promise resolving does not prove the
   * contract kept this state (a concurrent device may have won the same
   * version, or the delta may be rejected). Re-GET and compare `version` plus
   * the content fields (`display_name` / `handle` / `bio` / `avatar_mime` /
   * `avatar`) before reporting success, so a loser never caches a fake profile.
   */
  async publishState(
    instanceId: string,
    payloadText: string,
    authorId?: string,
  ): Promise<boolean> {
    const expected = parseFreenetProfileState(
      Array.from(new TextEncoder().encode(payloadText)),
    );
    if (expected === null) return false;
    const sent = await this.publishRawState(instanceId, payloadText);
    if (!sent) return false;
    const read = await this.getState(instanceId, authorId);
    if (!read.ok || read.state === null) return false;
    const stored = parseFreenetProfileState(read.state);
    if (stored === null) return false;
    return profileAcceptedByContract(stored, expected);
  }

  /** Read one profile; `null` when it is not hosted, unreadable or offline. */
  async getProfile(
    instanceId: string,
    authorId?: string,
  ): Promise<FreenetProfile | null> {
    const read = await this.getState(instanceId, authorId);
    if (!read.ok || read.state === null) return null;
    return parseFreenetProfileState(read.state);
  }

  /** Send one signed profile as a delta. `false` means the write did not land. */
  async publishProfile(
    instanceId: string,
    profile: FreenetProfile,
    authorId?: string,
  ): Promise<boolean> {
    return this.publishState(instanceId, JSON.stringify(profile), authorId);
  }

  /** Close the socket (safe to call repeatedly). */
  disconnect(): void {
    this.drop();
  }
}

/* ------------------------------------------------------------------------ */
/* Publish flow (own profile)                                               */
/* ------------------------------------------------------------------------ */

/** Inputs the feed/publisher needs, injected so this module stays testable. */
export interface PublishOwnProfileDeps {
  fetchStatus: () => Promise<{
    unlocked: boolean;
    authorId: string | null;
    profileContractId: string | null;
  } | null>;
  /** `freenet_profile_publish` — Rust signs, JS only forwards the result. */
  signProfile: (
    input: {
      handle: string;
      displayName: string;
      bio: string;
      avatar: string | null;
      avatarMime: string;
      version: number;
      updatedAt: number;
      previousUpdatedAt?: number;
      history: string[];
    },
    /** Identity the profile must be signed by (Rust `expected_author_id`). */
    expectedAuthorId?: string,
  ) => Promise<FreenetProfile | null>;
  /**
   * Existing append-only History currently held by the contract (empty when
   * the contract is unreadable/unpublished). Optional for older callers.
   */
  readContractHistory?: (instanceId: string) => Promise<string[] | null>;
  /**
   * Existing profile `updated_at` (presence clock never moves backwards).
   * Passed to Rust as `previousUpdatedAt` → `previous_updated_at`.
   */
  readContractUpdatedAt?: (instanceId: string) => Promise<number | null>;
  /** `freenet_profile_contract_id` — the instance id for a given author. */
  contractIdFor: (authorId: string) => Promise<string | null>;
  /**
   * The version the CONTRACT currently holds, or `null` when it cannot be read
   * (unhosted instance, offline node).
   *
   * The next version is `max(contract, cache) + 1`: trusting the SQLite cache
   * alone would let a reset/cleared database publish version 1 again, and the
   * contract's strict monotonicity would then reject every later update for good.
   */
  readContractVersion: (instanceId: string) => Promise<number | null>;
  publish: (
    instanceId: string,
    profile: FreenetProfile,
    authorId?: string,
  ) => Promise<boolean>;
  cachedVersion: (authorId: string) => Promise<number | null>;
  /** Persist the state that was just published (its avatar included). */
  storeProfile: (row: CachedFreenetProfile, profile: FreenetProfile) => Promise<void>;
  trace: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

/** Why a publish attempt ended the way it did (trace + test surface). */
export type PublishOwnProfileOutcome =
  | 'published'
  | 'skipped-no-identity'
  | 'skipped-locked'
  | 'skipped-no-contract'
  | 'skipped-no-handle'
  | 'sign-failed'
  | 'publish-failed';

/** The local profile fields a publish needs. */
export interface PublishOwnProfileInput {
  name: string;
  bio: string;
  /** A bundled `/avatars/N.webp` path or a `data:image/…` URL. */
  avatar: string;
  /** The handle candidate (derived from the name). */
  handle: string;
  /**
   * This device's own record ids (legacy input, IGNORED): History is write-only
   * on the wire and accumulated without bound, so publishes now always send
   * `history: []`.
   */
  historyIds?: readonly string[];
  /** Current profile `updated_at` (passed to Rust as `previous_updated_at`). */
  previousUpdatedAt?: number;
}

/**
 * The public avatar payload for a local avatar.
 *
 * The local profile allows a 200 KiB upload; the contract caps the DECODED
 * avatar at 64 KiB. An avatar that does not fit is simply not shared (docs
 * §10.7 ③) — the rest of the profile still publishes, because dropping the whole
 * update over an image would make renaming fail for everyone with a big avatar.
 * A bundled `/avatars/N.webp` path is a local file, not bytes we hold, so it is
 * not shared either.
 */
export function publicAvatarPayload(avatar: string): {
  base64: string | null;
  mime: string;
} {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(
    avatar.trim(),
  );
  if (match === null) return { base64: null, mime: '' };
  const mime = match[1] as string;
  const base64 = match[2] as string;
  // Fail-safe: a MIME outside the contract allowlist (e.g. image/gif) would
  // make the whole signed profile fail validation, so drop only the avatar.
  if (!FREENET_PROFILE_ALLOWED_AVATAR_MIMES.includes(mime)) {
    return { base64: null, mime: '' };
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  if (bytes <= 0 || bytes > FREENET_PROFILE_MAX_AVATAR_BYTES) {
    return { base64: null, mime: '' };
  }
  return { base64, mime };
}

/**
 * Sign and publish this device's profile.
 *
 * Skipped silently (trace only, no toast) when there is no identity, when it is
 * locked, or when the profile contract is not bundled — exactly like a timeline
 * post that stays local-only.
 *
 * The version is `max(contract, cache) + 1`, because the contract refuses an
 * equal or lower one AND because the cache can be missing the row (a reset
 * database, a first publish after a key change). Reading the contract first
 * keeps a lost cache from pinning this identity to version 1 forever.
 */
export async function publishOwnProfile(
  input: PublishOwnProfileInput,
  deps: PublishOwnProfileDeps,
): Promise<PublishOwnProfileOutcome> {
  const now = deps.now ?? Date.now;
  const status = await deps.fetchStatus();
  if (status === null || status.authorId === null) {
    deps.trace('freenet_profile_no_identity');
    return 'skipped-no-identity';
  }
  if (!status.unlocked) {
    deps.trace('freenet_profile_locked', { authorId: status.authorId });
    return 'skipped-locked';
  }
  const instanceId =
    status.profileContractId ?? (await deps.contractIdFor(status.authorId));
  if (instanceId === null) {
    deps.trace('freenet_profile_no_contract', { authorId: status.authorId });
    return 'skipped-no-contract';
  }
  // Read the contract BEFORE signing: the signed version is the one the
  // network will compare against, so it must not come from a cache that can
  // disagree with it.
  const contractVersion = await deps.readContractVersion(instanceId);
  const cached = await deps.cachedVersion(status.authorId);
  const version = Math.max(contractVersion ?? 0, cached ?? 0) + 1;
  // History is write-only on the wire (no reader consumes it) and used to grow
  // the state without bound; publishes always send an empty History now (the
  // contract accepts shrinking/clearing it since Wave 1C).
  const history: string[] = [];
  let previousUpdatedAt = input.previousUpdatedAt;
  if (previousUpdatedAt === undefined && deps.readContractUpdatedAt !== undefined) {
    try {
      previousUpdatedAt = (await deps.readContractUpdatedAt(instanceId)) ?? undefined;
    } catch {
      previousUpdatedAt = undefined;
    }
  }
  const avatar = publicAvatarPayload(input.avatar);
  // ONE display rule: raw input can be a placeholder (`Kitsune-LJSV` /
  // `@kitsune_ljsv`) or an empty handle. Never sign either — abort safely.
  const display = normalizeProfileDisplay(input.name, input.handle);
  if (display.handle.length === 0) {
    deps.trace('freenet_profile_no_handle', { authorId: status.authorId });
    return 'skipped-no-handle';
  }
  const signed = await deps.signProfile(
    {
      handle: display.handle,
      displayName: truncateUtf8(display.name, FREENET_PROFILE_MAX_DISPLAY_NAME_BYTES),
      bio: truncateUtf8(input.bio, FREENET_PROFILE_MAX_BIO_BYTES),
      avatar: avatar.base64,
      avatarMime: avatar.mime,
      version,
      updatedAt: now(),
      ...(previousUpdatedAt !== undefined ? { previousUpdatedAt } : {}),
      history,
    },
    status.authorId,
  );
  if (signed === null) {
    deps.trace('freenet_profile_sign_failed', { authorId: status.authorId });
    return 'sign-failed';
  }
  const published = await deps.publish(instanceId, signed, status.authorId);
  if (!published) {
    deps.trace('freenet_profile_publish_failed', {
      authorId: status.authorId,
      contractId: instanceId,
    });
    return 'publish-failed';
  }
  const storedDisplay = profileDisplayFrom(signed);
  await deps.storeProfile(
    {
      authorId: status.authorId,
      version: signed.version,
      handle: storedDisplay.handle,
      displayName: storedDisplay.name,
      fetchedAt: now(),
    },
    signed,
  );
  deps.trace('freenet_profile_publish', {
    authorId: status.authorId,
    contractId: instanceId,
    version: signed.version,
    avatar: signed.avatar !== null,
  });
  return 'published';
}

/* ------------------------------------------------------------------------ */
/* Retired profile contract auto-migration (contract rotation)              */
/* ------------------------------------------------------------------------ */

/** Ports for [`migrateRetiredProfileWith`], injected so the flow is testable. */
export interface RetiredProfileMigrationDeps {
  authorId: string;
  /** The CURRENT profile contract instance id for `authorId`. */
  currentInstanceId: string;
  /** Whether a previous successful migration is already recorded for `authorId`. */
  isAlreadyMigrated: (authorId: string) => boolean;
  /** Record completion (only called AFTER the re-publish landed). */
  markMigrated: (authorId: string) => void;
  /** `freenet_profile_retired_instance_ids` — retired ids, newest generation first. */
  retiredInstanceIds: (authorId: string) => Promise<readonly string[]>;
  /** Strict GET outcome (ok:false + reason distinguishes transport vs invalid state). */
  getState: (
    instanceId: string,
    authorId?: string,
  ) => Promise<FreenetContractStateRead>;
  /** Publish an already-signed profile state to the current contract. */
  publishProfile: (
    instanceId: string,
    profile: FreenetProfile,
    authorId?: string,
  ) => Promise<boolean>;
  trace: (event: string, data?: Record<string, unknown>) => void;
}

/** Why a retired-profile migration pass ended the way it did. */
export type RetiredProfileMigrationOutcome =
  | 'migrated'
  | 'skipped-done'
  | 'skipped-not-needed'
  | 'no-retired-profile'
  | 'read-failed'
  | 'publish-failed';

/**
 * Carry this identity's profile across a profile-contract rotation
 * (PROJECT_RULES #2979 / #2994):
 *
 * 1. If a previous migration is already marked done → skip.
 * 2. GET the CURRENT profile contract; an `!ok` read (transport OR invalid)
 *    ABORTS immediately (`read-failed`, no marker) instead of guessing. A
 *    readable profile means nothing to do.
 * 3. Otherwise walk the retired profile instance ids NEWEST FIRST. An `!ok`
 *    read with `reason !== 'invalid'` (transport failure / timeout / offline)
 *    ABORTS immediately WITHOUT falling through to older generations — a
 *    transient failure must not publish an older profile or mark done. Only
 *    an `invalid` retired state is skipped to the next generation (traced).
 * 4. Only a successful re-publish sets the completion marker (idempotent;
 *    a failed publish retries on the next pass and never loses old data).
 */
export async function migrateRetiredProfileWith(
  deps: RetiredProfileMigrationDeps,
): Promise<RetiredProfileMigrationOutcome> {
  if (deps.isAlreadyMigrated(deps.authorId)) return 'skipped-done';
  const currentRead = await deps.getState(deps.currentInstanceId, deps.authorId);
  if (!currentRead.ok) {
    deps.trace('freenet_profile_retired_migration_current_unreadable', {
      authorId: deps.authorId,
      reason: currentRead.reason ?? 'transport',
    });
    return 'read-failed';
  }
  const current =
    currentRead.state === null ? null : parseFreenetProfileState(currentRead.state);
  if (current !== null) return 'skipped-not-needed';
  let retired: readonly string[];
  try {
    retired = await deps.retiredInstanceIds(deps.authorId);
  } catch {
    retired = [];
  }
  for (const instanceId of retired) {
    if (
      typeof instanceId !== 'string' ||
      instanceId.length === 0 ||
      instanceId === deps.currentInstanceId
    ) {
      continue;
    }
    const read = await deps.getState(instanceId, deps.authorId);
    if (!read.ok) {
      if (read.reason === 'invalid') {
        // The generation's stored state is invalid/corrupt: skip to the next
        // (older) generation, traced rather than silent.
        deps.trace('freenet_profile_retired_migration_retired_invalid', {
          authorId: deps.authorId,
          retiredInstanceId: instanceId,
        });
        continue;
      }
      // Transport/offline failure: DO NOT fall through to an older generation.
      deps.trace('freenet_profile_retired_migration_retired_unreadable', {
        authorId: deps.authorId,
        retiredInstanceId: instanceId,
        reason: read.reason ?? 'transport',
      });
      return 'read-failed';
    }
    const profile =
      read.state === null ? null : parseFreenetProfileState(read.state);
    if (profile === null) {
      if (read.state !== null) {
        deps.trace('freenet_profile_retired_migration_retired_invalid', {
          authorId: deps.authorId,
          retiredInstanceId: instanceId,
        });
      }
      continue;
    }
    const published = await deps.publishProfile(
      deps.currentInstanceId,
      profile,
      deps.authorId,
    );
    if (!published) {
      deps.trace('freenet_profile_retired_migration_publish_failed', {
        authorId: deps.authorId,
        retiredInstanceId: instanceId,
        version: profile.version,
      });
      return 'publish-failed';
    }
    deps.markMigrated(deps.authorId);
    deps.trace('freenet_profile_retired_migrated', {
      authorId: deps.authorId,
      retiredInstanceId: instanceId,
      version: profile.version,
    });
    return 'migrated';
  }
  return 'no-retired-profile';
}
