/**
 * Freenet person bundle — one signed "person box" per identity (docs §10.16).
 * ---------------------------------------------------------------------------
 * The person box is the source of truth for one identity: profile, likes,
 * own posts/replies, handle, Discord id and the encrypted identity backup, all
 * in ONE state at ONE instance id (`freenet_person_instance_id(author_id)`),
 * replaced as a whole under a single monotonic `bundle_version`.
 *
 * This module holds the pure rules (wire parse/encode, version rule, sign-input
 * shaping, bundle → feed projections, the GET/apply and publish flows with
 * injected ports) plus the contract client. `person-bundle-runtime.ts` supplies
 * the real IPC/SQLite/localStorage ports.
 *
 * Same split as the profile contract: Rust signs (`freenet_person_sign_bundle`
 * returns the finished signed state), this layer sends it over the shared WS
 * transport. JS never builds a signing payload.
 *
 * Everything is fail-soft: no node, a locked identity or a failed GET is traced
 * and yields `null` / a skipped outcome, never a throw.
 * ---------------------------------------------------------------------------
 */

import {
  FreenetProfileClient,
  accountProfileName,
  chooseAccountAvatar,
  type FreenetContractStateRead,
  type FreenetProfileClientOptions,
} from './freenet-profile';
import {
  isCanonicalPostIdHex,
  type FreenetPost,
} from './freenet-timeline';
import { truncateUtf8, utf8Length } from './freenet-limits';

/** Contract caps (`crates/entei-freenet-person-contract`), mirrored for fail-closed parsing. */
export const PERSON_BUNDLE_MAX_HANDLE_BYTES = 64;
export const PERSON_BUNDLE_MAX_DISPLAY_NAME_BYTES = 64;
export const PERSON_BUNDLE_MAX_BIO_BYTES = 360;
export const PERSON_BUNDLE_MAX_AVATAR_BYTES = 64 * 1024;
export const PERSON_BUNDLE_MAX_AVATAR_B64_BYTES =
  Math.ceil(PERSON_BUNDLE_MAX_AVATAR_BYTES / 3) * 4;
export const PERSON_BUNDLE_MAX_AVATAR_MIME_BYTES = 64;
export const PERSON_BUNDLE_MAX_DISCORD_ID_BYTES = 32;
export const PERSON_BUNDLE_MAX_BACKUP_B64_BYTES = 8 * 1024;
export const PERSON_BUNDLE_MAX_POSTS = 200;
export const PERSON_BUNDLE_MAX_MESSAGE_BYTES = 360;
export const PERSON_BUNDLE_MAX_AUTHOR_BYTES = 64;
export const PERSON_BUNDLE_MAX_LIKES = 200;
export const PERSON_BUNDLE_MAX_PUBKEY_HEX_BYTES = 128;
export const PERSON_BUNDLE_MAX_SIG_HEX_BYTES = 512;

const ALLOWED_AVATAR_MIMES: readonly string[] = [
  'image/webp',
  'image/png',
  'image/jpeg',
];

/** Profile section of the box (display fields only; no per-section version). */
export interface PersonProfile {
  display_name: string;
  bio: string;
  /** Base64 of the avatar bytes, or `null` when none is shared. */
  avatar: string | null;
  avatar_mime: string;
}

export interface PersonLikes {
  liked_post_ids: string[];
}

/** One post/reply inside the box (field-for-field v3 `EnteiPost`). */
export interface BundlePost {
  id: string;
  author: string;
  handle: string;
  message: string;
  created_at: number;
  parent: string | null;
  pubkey: string;
  sig: string;
}

/** The whole person box, exactly as it travels over the wire. */
export interface PersonBundleState {
  bundle_version: number;
  updated_at: number;
  handle: string;
  discord_id: string;
  identity_backup: string | null;
  profile: PersonProfile;
  likes: PersonLikes;
  posts: BundlePost[];
  pubkey: string;
  sig: string;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

/** Decoded byte length of canonical base64 text, or `null` when malformed. */
function base64DecodedBytes(value: string): number | null {
  if (value.length === 0 || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bytes = (value.length * 3) / 4 - padding;
  return bytes > 0 ? bytes : null;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Contract `u64` fields: non-negative finite integers. */
function isUnsignedInt(value: unknown): value is number {
  return isFiniteNonNegative(value) && Number.isInteger(value);
}

function parsePersonProfile(raw: unknown): PersonProfile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const { display_name, bio, avatar, avatar_mime } = record;
  if (typeof display_name !== 'string') return null;
  if (utf8Length(display_name) > PERSON_BUNDLE_MAX_DISPLAY_NAME_BYTES) return null;
  if (typeof bio !== 'string' || utf8Length(bio) > PERSON_BUNDLE_MAX_BIO_BYTES) {
    return null;
  }
  if (typeof avatar_mime !== 'string') return null;
  if (utf8Length(avatar_mime) > PERSON_BUNDLE_MAX_AVATAR_MIME_BYTES) return null;
  if (avatar !== null && avatar !== undefined && typeof avatar !== 'string') {
    return null;
  }
  const avatarText = typeof avatar === 'string' ? avatar : null;
  if (avatarText === null) {
    if (avatar_mime.length !== 0) return null;
  } else {
    if (!ALLOWED_AVATAR_MIMES.includes(avatar_mime)) return null;
    if (avatarText.length > PERSON_BUNDLE_MAX_AVATAR_B64_BYTES) return null;
    const bytes = base64DecodedBytes(avatarText);
    if (bytes === null || bytes > PERSON_BUNDLE_MAX_AVATAR_BYTES) return null;
  }
  return {
    display_name,
    bio,
    avatar: avatarText,
    avatar_mime,
  };
}

function parseBundlePost(raw: unknown): BundlePost | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  const author = typeof record.author === 'string' ? record.author : '';
  const handle = typeof record.handle === 'string' ? record.handle : '';
  const message = typeof record.message === 'string' ? record.message : '';
  const pubkey = typeof record.pubkey === 'string' ? record.pubkey : '';
  const sig = typeof record.sig === 'string' ? record.sig : '';
  const createdAt = record.created_at;
  const rawParent = record.parent;
  let parent: string | null = null;
  if (rawParent !== undefined && rawParent !== null && rawParent !== '') {
    if (typeof rawParent !== 'string') return null;
    if (!isCanonicalPostIdHex(rawParent) || rawParent === id) return null;
    parent = rawParent;
  }
  if (!isCanonicalPostIdHex(id)) return null;
  if (author.length === 0 || utf8Length(author) > PERSON_BUNDLE_MAX_AUTHOR_BYTES) {
    return null;
  }
  if (handle.trim().length === 0 || utf8Length(handle) > PERSON_BUNDLE_MAX_HANDLE_BYTES) {
    return null;
  }
  if (
    message.trim().length === 0 ||
    utf8Length(message) > PERSON_BUNDLE_MAX_MESSAGE_BYTES
  ) {
    return null;
  }
  if (!isUnsignedInt(createdAt)) return null;
  if (
    !isLowerHex(pubkey) ||
    pubkey.length > PERSON_BUNDLE_MAX_PUBKEY_HEX_BYTES ||
    !isLowerHex(sig) ||
    sig.length > PERSON_BUNDLE_MAX_SIG_HEX_BYTES
  ) {
    return null;
  }
  return {
    id,
    author,
    handle,
    message,
    created_at: createdAt,
    parent,
    pubkey,
    sig,
  };
}

/**
 * Narrow one wire person bundle (fail-closed, mirroring the contract's
 * validation). `null` when any field is missing, malformed or over cap.
 */
export function parsePersonBundle(raw: unknown): PersonBundleState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { bundle_version, updated_at, handle, discord_id, identity_backup } = record;
  if (
    typeof bundle_version !== 'number' ||
    !Number.isInteger(bundle_version) ||
    bundle_version < 1
  ) {
    return null;
  }
  if (!isUnsignedInt(updated_at)) return null;
  if (typeof handle !== 'string' || handle.trim().length === 0) return null;
  if (utf8Length(handle) > PERSON_BUNDLE_MAX_HANDLE_BYTES) return null;
  if (typeof discord_id !== 'string') return null;
  if (utf8Length(discord_id) > PERSON_BUNDLE_MAX_DISCORD_ID_BYTES) return null;
  if (
    identity_backup !== null &&
    identity_backup !== undefined &&
    typeof identity_backup !== 'string'
  ) {
    return null;
  }
  let backup: string | null = null;
  if (typeof identity_backup === 'string') {
    if (identity_backup.length > PERSON_BUNDLE_MAX_BACKUP_B64_BYTES) return null;
    if (base64DecodedBytes(identity_backup) === null) return null;
    backup = identity_backup;
  }
  const profile = parsePersonProfile(record.profile);
  if (profile === null) return null;
  const rawLikes = record.likes;
  if (typeof rawLikes !== 'object' || rawLikes === null) return null;
  const rawLikedIds = (rawLikes as Record<string, unknown>).liked_post_ids;
  if (!Array.isArray(rawLikedIds)) return null;
  if (rawLikedIds.length > PERSON_BUNDLE_MAX_LIKES) return null;
  const liked: string[] = [];
  let previous: string | null = null;
  for (const item of rawLikedIds) {
    if (typeof item !== 'string' || !isCanonicalPostIdHex(item)) return null;
    // Strictly ascending == sorted + unique (canonical signed form).
    if (previous !== null && previous >= item) return null;
    previous = item;
    liked.push(item);
  }
  if (!Array.isArray(record.posts)) return null;
  if (record.posts.length > PERSON_BUNDLE_MAX_POSTS) return null;
  const posts: BundlePost[] = [];
  const seenIds = new Set<string>();
  for (const item of record.posts) {
    const post = parseBundlePost(item);
    if (post === null) return null;
    if (seenIds.has(post.id)) return null;
    seenIds.add(post.id);
    posts.push(post);
  }
  const pubkey = record.pubkey;
  const sig = record.sig;
  if (
    typeof pubkey !== 'string' ||
    !isLowerHex(pubkey) ||
    pubkey.length > PERSON_BUNDLE_MAX_PUBKEY_HEX_BYTES
  ) {
    return null;
  }
  if (
    typeof sig !== 'string' ||
    !isLowerHex(sig) ||
    sig.length > PERSON_BUNDLE_MAX_SIG_HEX_BYTES
  ) {
    return null;
  }
  return {
    bundle_version,
    updated_at,
    handle,
    discord_id,
    identity_backup: backup,
    profile,
    likes: { liked_post_ids: liked },
    posts,
    pubkey,
    sig,
  };
}

/** Outcome of decoding raw person-bundle state bytes. */
export type PersonBundleStateParse =
  | { kind: 'published'; bundle: PersonBundleState }
  | { kind: 'unpublished' }
  | { kind: 'invalid' };

/**
 * Decode contract state bytes, keeping "unpublished" distinct from "invalid".
 *
 * Empty bytes, missing state and the literal JSON `null` (4 bytes `null` —
 * what the node returns for a contract instance that has never been written)
 * all mean "not published yet", which is an ordinary state rather than a parse
 * failure. Anything else that fails `parsePersonBundle` is `invalid`.
 */
export function parsePersonBundleState(
  bytes: number[] | Uint8Array | null | undefined,
): PersonBundleStateParse {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0 || text === 'null') return { kind: 'unpublished' };
  try {
    const bundle = parsePersonBundle(JSON.parse(text) as unknown);
    return bundle === null ? { kind: 'invalid' } : { kind: 'published', bundle };
  } catch {
    return { kind: 'invalid' };
  }
}

/** Decode contract state bytes; empty / `null` = unpublished (`null`). */
export function parsePersonBundleStateBytes(
  bytes: number[] | Uint8Array | null | undefined,
): PersonBundleState | null {
  const parsed = parsePersonBundleState(bytes);
  return parsed.kind === 'published' ? parsed.bundle : null;
}

/** Wire bytes of one bundle (the JSON the contract stores and verifies). */
export function encodePersonBundleState(bundle: PersonBundleState): number[] {
  return Array.from(textEncoder.encode(JSON.stringify(bundle)));
}

/**
 * Next bundle version: `max(contract, local) + 1` (docs §10.16.5).
 *
 * The contract only accepts a STRICTLY higher version, and a device that lost
 * its local cache must still move past the contract's current version — so the
 * contract side is the floor and the local high-water mark is the other.
 */
export function nextBundleVersion(
  contractVersion: number | null | undefined,
  localVersion: number | null | undefined,
): number {
  const contract = typeof contractVersion === 'number' && contractVersion > 0 ? contractVersion : 0;
  const local = typeof localVersion === 'number' && localVersion > 0 ? localVersion : 0;
  return Math.max(contract, local) + 1;
}

/* ------------------------------------------------------------------------ */
/* Local snapshot → sign input                                              */
/* ------------------------------------------------------------------------ */

/** Local state the box is built from (before signing). */
export interface PersonBundleLocalSnapshot {
  handle: string;
  discordId: string;
  identityBackup: string | null;
  profile: {
    displayName: string;
    bio: string;
    avatar: string | null;
    avatarMime: string;
  };
  likedPostIds: readonly string[];
  posts: readonly FreenetPost[];
}

/**
 * The argument object of `freenet_person_sign_bundle`.
 *
 * Tauri converts the Rust command's snake_case parameters to camelCase JS keys;
 * the nested contract structs (`PersonProfile`, `PersonLikes`, `BundlePost`)
 * keep their serde snake_case field names.
 */
export interface PersonBundleSignInput {
  handle: string;
  discordId: string;
  identityBackup: string | null;
  profile: PersonProfile;
  likes: PersonLikes;
  posts: BundlePost[];
  bundleVersion: number;
  updatedAt: number;
}

/** Validated identity backup base64, or `null` when absent/malformed/over cap. */
function validIdentityBackup(value: string | null): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= PERSON_BUNDLE_MAX_BACKUP_B64_BYTES &&
    base64DecodedBytes(value) !== null
    ? value
    : null;
}

/** Canonical like id list: canonical 64-hex only, sorted unique, capped. */
export function canonicalBundleLikeIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => isCanonicalPostIdHex(id)))]
    .sort()
    .slice(0, PERSON_BUNDLE_MAX_LIKES);
}

/**
 * Wire post → box post, or `null` when the item cannot pass the contract's
 * own post checks (a single bad post must not make the whole box fail to sign).
 */
export function bundlePostFromWire(post: FreenetPost): BundlePost | null {
  if (!isCanonicalPostIdHex(post.id)) return null;
  if (
    post.author.length === 0 ||
    utf8Length(post.author) > PERSON_BUNDLE_MAX_AUTHOR_BYTES
  ) {
    return null;
  }
  if (
    post.handle.trim().length === 0 ||
    utf8Length(post.handle) > PERSON_BUNDLE_MAX_HANDLE_BYTES
  ) {
    return null;
  }
  const message = truncateUtf8(post.message, PERSON_BUNDLE_MAX_MESSAGE_BYTES);
  if (message.trim().length === 0) return null;
  let parent: string | null = null;
  if (post.parent !== null && post.parent !== undefined && post.parent !== '') {
    // A self-referencing or non-canonical parent is rejected by the contract.
    if (!isCanonicalPostIdHex(post.parent) || post.parent === post.id) return null;
    parent = post.parent;
  }
  if (
    !isLowerHex(post.pubkey) ||
    post.pubkey.length > PERSON_BUNDLE_MAX_PUBKEY_HEX_BYTES ||
    !isLowerHex(post.sig) ||
    post.sig.length > PERSON_BUNDLE_MAX_SIG_HEX_BYTES
  ) {
    return null;
  }
  if (!isUnsignedInt(post.created_at)) return null;
  return {
    id: post.id,
    author: post.author,
    handle: post.handle,
    message,
    created_at: post.created_at,
    parent,
    pubkey: post.pubkey,
    sig: post.sig,
  };
}

/**
 * Shape the local snapshot into the sign-input fields.
 *
 * The box holds the newest `MAX_POSTS` entries (sorted by `created_at` desc,
 * unique by id) and the canonical like list; display name and bio are clipped
 * to the contract caps so an over-long local bio cannot make every publish fail
 * the signer's own bounds check.
 */
export function buildPersonBundleSignInput(
  snapshot: PersonBundleLocalSnapshot,
  bundleVersion: number,
  updatedAt: number,
): PersonBundleSignInput {
  const byId = new Map<string, BundlePost>();
  for (const post of snapshot.posts) {
    const boxed = bundlePostFromWire(post);
    if (boxed === null) continue;
    if (!byId.has(boxed.id)) byId.set(boxed.id, boxed);
  }
  const posts = [...byId.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, PERSON_BUNDLE_MAX_POSTS);
  const rawAvatar = snapshot.profile.avatar;
  const rawMime = snapshot.profile.avatarMime;
  const avatarValid =
    typeof rawAvatar === 'string' &&
    ALLOWED_AVATAR_MIMES.includes(rawMime) &&
    rawAvatar.length <= PERSON_BUNDLE_MAX_AVATAR_B64_BYTES &&
    (() => {
      const bytes = base64DecodedBytes(rawAvatar);
      return bytes !== null && bytes <= PERSON_BUNDLE_MAX_AVATAR_BYTES;
    })();
  const avatar: string | null =
    avatarValid && typeof rawAvatar === 'string' ? rawAvatar : null;
  const identityBackup = validIdentityBackup(snapshot.identityBackup);
  const profile: PersonProfile = {
    display_name: truncateUtf8(
      snapshot.profile.displayName,
      PERSON_BUNDLE_MAX_DISPLAY_NAME_BYTES,
    ),
    bio: truncateUtf8(snapshot.profile.bio, PERSON_BUNDLE_MAX_BIO_BYTES),
    avatar,
    avatar_mime: avatar === null ? '' : rawMime,
  };
  return {
    handle: truncateUtf8(snapshot.handle, PERSON_BUNDLE_MAX_HANDLE_BYTES),
    discordId: truncateUtf8(snapshot.discordId, PERSON_BUNDLE_MAX_DISCORD_ID_BYTES),
    identityBackup,
    profile,
    likes: { liked_post_ids: canonicalBundleLikeIds(snapshot.likedPostIds) },
    posts,
    bundleVersion,
    updatedAt,
  };
}

/**
 * True when the local snapshot carries nothing worth signing (no posts, likes,
 * profile text, avatar, handle, discord id or identity backup). Publishing is
 * skipped for such a snapshot so an empty local state can never overwrite the
 * existing box (which may hold another device's posts/likes/backup).
 */
export function isPersonBundleSnapshotEmpty(
  snapshot: PersonBundleLocalSnapshot,
): boolean {
  return (
    snapshot.posts.length === 0 &&
    snapshot.likedPostIds.length === 0 &&
    validIdentityBackup(snapshot.identityBackup) === null &&
    snapshot.handle.trim().length === 0 &&
    snapshot.discordId.trim().length === 0 &&
    snapshot.profile.displayName.trim().length === 0 &&
    snapshot.profile.bio.trim().length === 0 &&
    (snapshot.profile.avatar === null || snapshot.profile.avatar.length === 0)
  );
}

/**
 * Merge the local snapshot with the CURRENT contract box before signing.
 *
 * The box is replaced as a whole, so publishing from a device whose local
 * state is partial must not wipe what another device published:
 * - `posts`: union by id (newest `MAX_POSTS` kept)
 * - `likes`: union of the local canonical ids and the current box's likes
 * - `identity_backup`: local value when valid, else the current box's value
 * - `handle` / `discord_id` / `profile`: local value when non-empty, else the
 *   current box's value (an empty local field never clears the box's field)
 */
export function mergePersonBundleSnapshot(
  snapshot: PersonBundleLocalSnapshot,
  current: PersonBundleState | null,
): PersonBundleLocalSnapshot {
  if (current === null) return snapshot;
  const localAvatarPresent =
    snapshot.profile.avatar !== null &&
    snapshot.profile.avatar.length > 0 &&
    snapshot.profile.avatarMime.length > 0;
  return {
    handle:
      snapshot.handle.trim().length > 0 ? snapshot.handle : current.handle,
    discordId:
      snapshot.discordId.trim().length > 0
        ? snapshot.discordId
        : current.discord_id,
    identityBackup:
      validIdentityBackup(snapshot.identityBackup) ?? current.identity_backup,
    profile: {
      displayName:
        snapshot.profile.displayName.trim().length > 0
          ? snapshot.profile.displayName
          : current.profile.display_name,
      bio:
        snapshot.profile.bio.trim().length > 0
          ? snapshot.profile.bio
          : current.profile.bio,
      avatar: localAvatarPresent
        ? snapshot.profile.avatar
        : current.profile.avatar,
      avatarMime: localAvatarPresent
        ? snapshot.profile.avatarMime
        : current.profile.avatar_mime,
    },
    likedPostIds: [...current.likes.liked_post_ids, ...snapshot.likedPostIds],
    posts: mergeOwnSignedPosts(current.posts, snapshot.posts),
  };
}

/* ------------------------------------------------------------------------ */
/* Bundle → feed projections                                                */
/* ------------------------------------------------------------------------ */

/** Box posts as wire posts (mergeable into the remote feed unchanged). */
export function bundleToFreenetPosts(bundle: PersonBundleState): FreenetPost[] {
  return bundle.posts.map((post) => ({
    id: post.id,
    author: post.author,
    handle: post.handle,
    message: post.message,
    created_at: post.created_at,
    parent: post.parent,
    pubkey: post.pubkey,
    sig: post.sig,
  }));
}

/**
 * The owner's likes as a REFLECTION-ONLY view of the box.
 *
 * Deliberately NOT a v3 `FreenetLikeSet`: the box carries one signature over
 * everything, not a per-like-set signature, and its `bundle_version` lives in
 * a different space than the timeline v3 LWW counter. Feeding a bundle-derived
 * object into v3 comparison/`previous` selection/same-id short-circuits would
 * let it dominate the mirror and mark unpublished like sets as already
 * published — so it has no `sig`/`pubkey` and is only used to display likes.
 */
export interface BundleLikesView {
  author: string;
  liked_post_ids: string[];
  updated_at: number;
  bundle_version: number;
}

export function bundleLikesView(
  bundle: PersonBundleState,
  authorId: string,
): BundleLikesView {
  return {
    author: authorId,
    liked_post_ids: [...bundle.likes.liked_post_ids],
    updated_at: bundle.updated_at,
    bundle_version: bundle.bundle_version,
  };
}

/** Local profile facts the bundle profile apply needs (shared with hydration). */
export interface BundleProfileApplyOptions {
  localAvatarEditedAt: () => number;
  shouldResetAvatar: () => boolean;
  bundledAvatar: () => string;
}

/**
 * The local profile update a bundle contributes, or `null` when unusable.
 *
 * Uses the SAME rules as profile-contract hydration: `accountProfileName`
 * (placeholder names / `@handle` copies fall back to the username) and
 * `chooseAccountAvatar` (avatar freshness guard against a newer local edit,
 * bundled reset when the box shares none). A bundle can therefore never roll
 * back a newer local avatar or save a placeholder name.
 */
export function bundleProfileUpdate(
  bundle: PersonBundleState,
  options: BundleProfileApplyOptions,
): {
  name: string;
  username: string;
  bio: string;
  avatar?: string;
} | null {
  const { name, username } = accountProfileName(
    bundle.profile.display_name,
    bundle.handle,
  );
  if (name.length === 0 && username.length === 0) return null;
  const resolvedAvatar =
    bundle.profile.avatar !== null
      ? `data:${bundle.profile.avatar_mime};base64,${bundle.profile.avatar}`
      : null;
  const avatar = chooseAccountAvatar({
    hasAvatarNone: bundle.profile.avatar === null,
    resolvedAvatar,
    accountFetchedAt: bundle.updated_at,
    localAvatarEditedAtMs: options.localAvatarEditedAt(),
    shouldResetAvatar: options.shouldResetAvatar(),
    bundledAvatar: options.bundledAvatar(),
  });
  return {
    name,
    username,
    bio: bundle.profile.bio,
    ...(avatar !== undefined ? { avatar } : {}),
  };
}

/** Ports for [`applyOwnPersonBundle`], injected so the rule stays testable. */
export interface PersonBundleApplyDeps {
  /** Unpublished local edits win: the account profile must not roll them back. */
  hasUnpublishedLocalEdits: () => boolean;
  /** Avatar freshness inputs (shared predicate with profile hydration). */
  localAvatarEditedAt: () => number;
  shouldResetAvatar: () => boolean;
  bundledAvatar: () => string;
  /**
   * True when this bundle is older than a newer local publish or newer applied
   * account profile — then the profile and handle pin are skipped (likes/posts
   * still apply).
   */
  isStaleBundle: (bundle: PersonBundleState) => boolean;
  applyProfile: (update: {
    name: string;
    username: string;
    bio?: string;
    avatar?: string;
  }) => void;
  updatePinnedHandle: (authorId: string, handle: string) => void;
  /** Called once the bundle's profile was actually applied (freshness marker). */
  recordAppliedBundle: (bundle: PersonBundleState) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
}

export interface PersonBundleApplyResult {
  appliedProfile: boolean;
  /**
   * True when the bundle was older than a newer local publish/apply: EVERYTHING
   * (profile, handle pin, likes and posts) is skipped so a stale box cannot roll
   * back the local state, not just the profile.
   */
  stale: boolean;
  /** Reflection-only likes view; `null` when stale (nothing to adopt). */
  likes: BundleLikesView | null;
  posts: FreenetPost[];
}

/**
 * Reflect one verified bundle into local state (docs §10.16 Web wiring):
 * profile → local hydration (freshness + stale guards shared with the profile
 * path), likes → reflection-only view, posts → remote feed merge.
 *
 * A STALE bundle (older than a newer local publish/apply) is skipped wholesale:
 * a stale GET must not resurrect old likes or posts either.
 */
export function applyOwnPersonBundle(
  bundle: PersonBundleState,
  authorId: string,
  deps: PersonBundleApplyDeps,
): PersonBundleApplyResult {
  if (deps.isStaleBundle(bundle)) {
    deps.trace('person_bundle_skipped_stale', {
      authorId,
      bundleVersion: bundle.bundle_version,
    });
    return { appliedProfile: false, stale: true, likes: null, posts: [] };
  }
  let appliedProfile = false;
  if (deps.hasUnpublishedLocalEdits()) {
    deps.trace('person_bundle_profile_skipped_unpublished', { authorId });
  } else {
    const update = bundleProfileUpdate(bundle, {
      localAvatarEditedAt: deps.localAvatarEditedAt,
      shouldResetAvatar: deps.shouldResetAvatar,
      bundledAvatar: deps.bundledAvatar,
    });
    if (update !== null) {
      deps.applyProfile(update);
      const username = update.username;
      if (username.length > 0) deps.updatePinnedHandle(authorId, `@${username}`);
      deps.recordAppliedBundle(bundle);
      appliedProfile = true;
      deps.trace('person_bundle_profile_applied', {
        authorId,
        bundleVersion: bundle.bundle_version,
      });
    }
  }
  return {
    appliedProfile,
    stale: false,
    likes: bundleLikesView(bundle, authorId),
    posts: bundleToFreenetPosts(bundle),
  };
}

/* ------------------------------------------------------------------------ */
/* Own signed posts (the local source for the box's `posts[]`)              */
/* ------------------------------------------------------------------------ */

/**
 * Merge signed own wire posts, keeping unique ids and the newest `MAX_POSTS`.
 * These are the posts THIS device signed (published or queued) — the box's
 * posts section is built from them, since local timeline rows do not persist
 * the wire `sig`/`pubkey`.
 */
export function mergeOwnSignedPosts(
  existing: readonly FreenetPost[],
  incoming: readonly FreenetPost[],
): FreenetPost[] {
  const byId = new Map<string, FreenetPost>();
  for (const post of existing) {
    if (isCanonicalPostIdHex(post.id)) byId.set(post.id, post);
  }
  for (const post of incoming) {
    if (isCanonicalPostIdHex(post.id)) byId.set(post.id, post);
  }
  return [...byId.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, PERSON_BUNDLE_MAX_POSTS);
}

/* ------------------------------------------------------------------------ */
/* Flows (injected ports)                                                   */
/* ------------------------------------------------------------------------ */

/** Ports for the GET (fetch) flow. */
export interface PersonBundleFetchDeps {
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  instanceIdFor: (authorId: string) => Promise<string | null>;
  getState: (instanceId: string) => Promise<FreenetContractStateRead>;
  recordVersion: (instanceId: string, version: number) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
}

export interface PersonBundleFetchResult {
  authorId: string | null;
  /** The contract instance id the bundle came from, or `null` when unresolved. */
  instanceId: string | null;
  bundle: PersonBundleState | null;
}

/**
 * GET this identity's person box. `null` bundle covers "no identity", "locked",
 * "offline / GET failed" and "unpublished" — the caller keeps its local state
 * in every one of those cases.
 */
export async function fetchOwnPersonBundleWith(
  deps: PersonBundleFetchDeps,
): Promise<PersonBundleFetchResult> {
  const status = await deps.fetchStatus();
  if (status === null || status.authorId === null) {
    return { authorId: null, instanceId: null, bundle: null };
  }
  if (!status.unlocked) {
    deps.trace('person_bundle_fetch_locked', { authorId: status.authorId });
    return { authorId: status.authorId, instanceId: null, bundle: null };
  }
  const instanceId = await deps.instanceIdFor(status.authorId);
  if (instanceId === null) {
    deps.trace('person_bundle_no_contract', { authorId: status.authorId });
    return { authorId: status.authorId, instanceId: null, bundle: null };
  }
  const read = await deps.getState(instanceId);
  if (!read.ok) {
    deps.trace('person_bundle_get_failed', { authorId: status.authorId });
    return { authorId: status.authorId, instanceId, bundle: null };
  }
  if (read.state === null) {
    return { authorId: status.authorId, instanceId, bundle: null };
  }
  const parsed = parsePersonBundleState(read.state);
  if (parsed.kind === 'unpublished') {
    // Not an error: a missing box is the ordinary state of a new identity.
    return { authorId: status.authorId, instanceId, bundle: null };
  }
  if (parsed.kind === 'invalid') {
    deps.trace('person_bundle_invalid_state', { authorId: status.authorId });
    return { authorId: status.authorId, instanceId, bundle: null };
  }
  const bundle = parsed.bundle;
  // The contract's version is the high-water mark the next publish must pass.
  deps.recordVersion(instanceId, bundle.bundle_version);
  deps.trace('person_bundle_fetched', {
    authorId: status.authorId,
    bundleVersion: bundle.bundle_version,
    posts: bundle.posts.length,
  });
  return { authorId: status.authorId, instanceId, bundle };
}

/** Ports for the publish flow. */
export interface PersonBundlePublishDeps {
  fetchStatus: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  instanceIdFor: (authorId: string) => Promise<string | null>;
  getState: (instanceId: string) => Promise<FreenetContractStateRead>;
  publishState: (instanceId: string, payloadText: string) => Promise<boolean>;
  signBundle: (
    input: PersonBundleSignInput,
    expectedAuthorId?: string,
  ) => Promise<PersonBundleState | null>;
  collect: (authorId: string) => Promise<PersonBundleLocalSnapshot>;
  localVersion: (instanceId: string) => number | null;
  recordVersion: (instanceId: string, version: number) => void;
  /**
   * Records the bundle this device just published (version + updated_at) so a
   * later GET of an older box cannot roll the profile back.
   */
  recordPublished?: (
    instanceId: string,
    version: number,
    updatedAt: number,
  ) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

export type PersonBundlePublishOutcome =
  | 'published'
  | 'skipped-no-identity'
  | 'skipped-locked'
  | 'skipped-no-contract'
  | 'skipped-empty'
  | 'state-unavailable'
  | 'sign-failed'
  | 'publish-failed';

/**
 * Sign and publish the whole person box.
 *
 * `bundle_version = max(contract, local) + 1`. The contract state is read
 * FIRST: if the GET fails (offline, unreadable) or its state is not valid, the
 * publish is abandoned instead of guessing a version the network might reject
 * forever (docs §10.16.5).
 */
export async function publishOwnPersonBundleWith(
  deps: PersonBundlePublishDeps,
): Promise<PersonBundlePublishOutcome> {
  const status = await deps.fetchStatus();
  if (status === null || status.authorId === null) {
    deps.trace('person_bundle_no_identity');
    return 'skipped-no-identity';
  }
  if (!status.unlocked) {
    deps.trace('person_bundle_locked', { authorId: status.authorId });
    return 'skipped-locked';
  }
  const instanceId = await deps.instanceIdFor(status.authorId);
  if (instanceId === null) {
    deps.trace('person_bundle_no_contract', { authorId: status.authorId });
    return 'skipped-no-contract';
  }
  const read = await deps.getState(instanceId);
  if (!read.ok) {
    deps.trace('person_bundle_publish_get_failed', { authorId: status.authorId });
    return 'state-unavailable';
  }
  let contractVersion = 0;
  let currentBundle: PersonBundleState | null = null;
  if (read.state !== null) {
    const parsed = parsePersonBundleState(read.state);
    if (parsed.kind === 'invalid') {
      deps.trace('person_bundle_publish_invalid_state', { authorId: status.authorId });
      return 'state-unavailable';
    }
    // Unpublished (`null` bytes) leaves the contract floor at 0 so the first
    // publish signs v1.
    if (parsed.kind === 'published') {
      currentBundle = parsed.bundle;
      contractVersion = parsed.bundle.bundle_version;
    }
  }
  const version = nextBundleVersion(contractVersion, deps.localVersion(instanceId));
  const now = deps.now ?? Date.now;
  let snapshot: PersonBundleLocalSnapshot;
  try {
    snapshot = await deps.collect(status.authorId);
  } catch {
    deps.trace('person_bundle_collect_failed', { authorId: status.authorId });
    return 'state-unavailable';
  }
  if (isPersonBundleSnapshotEmpty(snapshot)) {
    // Explicit guard: an empty local snapshot must never replace the box with
    // an empty one (another device's posts/likes/backup/identity stay intact).
    deps.trace('person_bundle_publish_skipped_empty', {
      authorId: status.authorId,
      hasContractState: currentBundle !== null,
    });
    return 'skipped-empty';
  }
  const mergedSnapshot = mergePersonBundleSnapshot(snapshot, currentBundle);
  const input = buildPersonBundleSignInput(mergedSnapshot, version, now());
  let signed: PersonBundleState | null = null;
  try {
    signed = await deps.signBundle(input, status.authorId);
  } catch {
    signed = null;
  }
  if (signed === null) {
    deps.trace('person_bundle_sign_failed', { authorId: status.authorId, version });
    return 'sign-failed';
  }
  let published = false;
  try {
    published = await deps.publishState(instanceId, JSON.stringify(signed));
  } catch {
    published = false;
  }
  if (!published) {
    deps.trace('person_bundle_publish_failed', {
      authorId: status.authorId,
      contractId: instanceId,
      version,
    });
    return 'publish-failed';
  }
  deps.recordVersion(instanceId, signed.bundle_version);
  deps.recordPublished?.(instanceId, signed.bundle_version, signed.updated_at);
  deps.trace('person_bundle_publish', {
    authorId: status.authorId,
    contractId: instanceId,
    version: signed.bundle_version,
    posts: signed.posts.length,
  });
  return 'published';
}

/* ------------------------------------------------------------------------ */
/* Contract client                                                          */
/* ------------------------------------------------------------------------ */

/**
 * Read/write client for the person bundle contract.
 *
 * Reuses the profile contract's serialized, fail-soft WebSocket transport (one
 * GET at a time, reconnect on demand) and adds the bundle's own parse/encode.
 */
export class PersonBundleClient {
  private readonly transport: FreenetProfileClient;

  constructor(options: FreenetProfileClientOptions = {}) {
    this.transport = new FreenetProfileClient(options);
  }

  /** Raw GET outcome (ok:false = failed; ok:true + state:null = unpublished). */
  getBundleState(instanceId: string): Promise<FreenetContractStateRead> {
    return this.transport.getState(instanceId);
  }

  /** The verified bundle, or `null` (unpublished / unreadable / offline). */
  async getBundle(instanceId: string): Promise<PersonBundleState | null> {
    const read = await this.transport.getState(instanceId);
    if (!read.ok || read.state === null) return null;
    return parsePersonBundleStateBytes(read.state);
  }

  /** Send one signed bundle as a delta update. */
  publishBundle(instanceId: string, bundle: PersonBundleState): Promise<boolean> {
    return this.publishState(instanceId, JSON.stringify(bundle));
  }

  /** Send one JSON state payload as a delta update. */
  publishState(instanceId: string, payloadText: string): Promise<boolean> {
    return this.transport.publishState(instanceId, payloadText);
  }

  disconnect(): void {
    this.transport.disconnect();
  }
}
