/**
 * Freenet identity IPC — the web half of `src-tauri/src/freenet_identity.rs`.
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.4 / §10.7 ①.
 *
 * The identity is a 32-byte master seed sealed on disk (Argon2id +
 * XChaCha20-Poly1305). Its unlock password NEVER goes through `tracedInvoke`:
 * `tracedInvoke` writes its arguments into the trace journal, so the two
 * password-bearing commands (`freenet_identity_create`, `freenet_identity_unlock`)
 * are called through the raw Tauri `invoke` here instead. The Rust side never
 * journals those arguments either.
 *
 * The seed itself never crosses IPC in either direction: the commands return
 * only `IdentityStatus` (exists / unlocked / authorId / pubkeyHex /
 * profileContractId) and signed posts.
 *
 * The signing command (`freenet_timeline_sign_post`) returns the finished
 * wire post — id, canonical payload and signature are built in Rust from
 * `entei_freenet_contract`'s own functions, so JS never re-implements the
 * canonicalization and the signer can never disagree with the verifier.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import { parseSignedFreenetPost, type FreenetPost } from './freenet-timeline';
import { parseSignedFreenetLikeSet, type FreenetLikeSet } from './freenet-timeline';
import { resolveIdentityHandle } from './freenet-identity-handle';

/** Public identity state (never contains key material). */
export interface FreenetIdentityStatus {
  /** An identity file exists on disk. */
  exists: boolean;
  /** The seed is unlocked in the Rust process right now. */
  unlocked: boolean;
  /** base58 key-set id; `null` when no readable identity exists. */
  authorId: string | null;
  /** hex `VerifyingKeySet::to_bytes()`; `null` when none exists. */
  pubkeyHex: string | null;
  /** Profile contract instance id — not implemented yet (always `null`). */
  profileContractId: string | null;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Narrow the IPC reply; `null` when it is not an identity status. */
export function parseIdentityStatus(raw: unknown): FreenetIdentityStatus | null {
  if (raw === null || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.exists !== 'boolean' || typeof candidate.unlocked !== 'boolean') {
    return null;
  }
  return {
    exists: candidate.exists,
    unlocked: candidate.unlocked,
    authorId: optionalString(candidate.authorId),
    pubkeyHex: optionalString(candidate.pubkeyHex),
    profileContractId: optionalString(candidate.profileContractId),
  };
}

/**
 * Whether this runtime can own a Freenet identity.
 *
 * Desktop and Android both run the same in-process Freenet node and the same
 * Rust identity commands (Rule #2694: Android is Tauri too, so `isTauri()` is
 * the whole condition — no platform split).
 */
export function identityRuntimeAvailable(): boolean {
  return isTauri();
}

/** `freenet_identity_status` — public data only, safe to trace. */
export async function fetchFreenetIdentityStatus(): Promise<FreenetIdentityStatus | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    return parseIdentityStatus(await tracedInvoke('freenet_identity_status'));
  } catch {
    return null;
  }
}

/**
 * `freenet_identity_create` — derives and seals a fresh identity and unlocks it.
 * Raw `invoke`: the password must not reach the trace journal.
 */
export async function createFreenetIdentity(
  password: string,
): Promise<FreenetIdentityStatus> {
  const raw = await invoke<unknown>('freenet_identity_create', { password });
  const status = parseIdentityStatus(raw);
  if (status === null) throw new Error('freenet_identity_create returned no status');
  return status;
}

/**
 * `freenet_identity_unlock` — a wrong password rejects (AEAD tag failure).
 * Raw `invoke`: the password must not reach the trace journal.
 */
export async function unlockFreenetIdentity(
  password: string,
): Promise<FreenetIdentityStatus> {
  const raw = await invoke<unknown>('freenet_identity_unlock', { password });
  const status = parseIdentityStatus(raw);
  if (status === null) throw new Error('freenet_identity_unlock returned no status');
  return status;
}

/**
 * `freenet_identity_export_backup` — the encrypted `identity.json` as base64.
 *
 * Raw `invoke`: the reply is key-material ciphertext (already Argon2id +
 * XChaCha20-Poly1305 on disk), so it is not written to the trace journal. The
 * Rust command requires the identity to be unlocked; `null` on any failure.
 */
export async function exportFreenetIdentityBackup(): Promise<string | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    const raw = await invoke<unknown>('freenet_identity_export_backup');
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * `freenet_identity_import_backup` — open a backup blob with `password`, save
 * it as this device's identity, and unlock it. A wrong password rejects (AEAD
 * tag failure) and writes nothing.
 *
 * Raw `invoke`: the password must not reach the trace journal.
 */
export async function importFreenetIdentityBackup(
  blob: string,
  password: string,
): Promise<FreenetIdentityStatus> {
  const raw = await invoke<unknown>('freenet_identity_import_backup', {
    blob,
    password,
  });
  const status = parseIdentityStatus(raw);
  if (status === null) throw new Error('freenet_identity_import_backup returned no status');
  return status;
}

/** `freenet_identity_lock` — zeroizes the in-memory seed. */
export async function lockFreenetIdentity(): Promise<FreenetIdentityStatus | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    return parseIdentityStatus(await tracedInvoke('freenet_identity_lock'));
  } catch {
    return null;
  }
}

/**
 * Whether an IPC rejection means the installed command is an OLDER build that
 * does not accept the `expectedAuthorId` argument (extra/unknown field), as
 * opposed to a genuine refusal (identity mismatch / locked identity). Only
 * this class of error may fall back to the legacy call without the argument.
 */
export function isUnknownExpectedAuthorArg(error: unknown): boolean {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error !== null && typeof error === 'object' && 'cause' in error
          ? String((error as { cause?: unknown }).cause)
          : String(error);
  return /expectedAuthorId|expected_author_id|unknown (?:field|argument)|unexpected argument|invalid args/i.test(
    text,
  );
}

/** Inputs for one signed post (all public — the message is about to be public). */
export interface SignTimelinePostInput {
  created_at: number;
  /**
   * The handle the post should carry. It is a CANDIDATE: the handle currently
   * pinned to this identity wins (see `freenet-identity-handle.ts` for why a
   * signed handle is fixed rather than re-derived from the profile). A profile
   * rename repins it, so a post signed AFTER the rename claims the new name,
   * while posts signed before keep theirs.
   */
  handle: string;
  message: string;
  /**
   * Parent post's canonical id for a reply; omitted/null means a top-level
   * post (v3 timeline contract).
   */
  parent?: string | null;
  /**
   * The signer's identity id, from the status the caller already fetched.
   * Passed in (not re-read here) so signing costs exactly one IPC round trip;
   * `null` only when no identity is readable, in which case no pin applies.
   */
  authorId: string | null;
  /**
   * Per-post comment opt-in (default OFF). A reply (`parent` non-empty) is
   * ALWAYS signed with `false` regardless of this input.
   */
  commentsEnabled?: boolean;
  /**
   * Identity the post should be signed by. When provided it is sent to the
   * Rust signer as `expectedAuthorId` (Rust `expected_author_id`) so a
   * GET/pause→sign identity switch cannot sign under another key; an older
   * command that rejects the extra argument falls back to the legacy call.
   */
  expectedAuthorId?: string;
}

/**
 * `freenet_timeline_sign_post` — Rust computes the canonical id and payload,
 * signs it, and hands back the complete wire post. `null` means the post could
 * not be signed (locked identity, over-cap input, IPC failure).
 *
 * The handle is resolved here (not in Rust) because the pin lives with the
 * profile store, which is the web layer's business: Rust only ever signs what
 * it is handed, so the verifier's definition of the payload stays untouched.
 */
export async function signFreenetPost(
  input: SignTimelinePostInput,
): Promise<FreenetPost | null> {
  if (!identityRuntimeAvailable()) return null;
  const handle = resolveIdentityHandle(input.authorId, input.handle);
  if (handle.length === 0) return null;
  const hasParent =
    typeof input.parent === 'string' && input.parent.length > 0;
  // Replies never enable comments (the contract rejects a reply with
  // `comments_enabled: true`).
  const commentsEnabled = hasParent ? false : input.commentsEnabled === true;
  const baseArgs = {
    createdAt: input.created_at,
    handle,
    message: input.message,
    parent: input.parent ?? null,
    commentsEnabled,
  };
  if (
    typeof input.expectedAuthorId === 'string' &&
    input.expectedAuthorId.length > 0
  ) {
    try {
      const raw = await tracedInvoke('freenet_timeline_sign_post', {
        ...baseArgs,
        expectedAuthorId: input.expectedAuthorId,
      });
      return parseSignedFreenetPost(raw);
    } catch (error) {
      // ONLY an older command that does not know the argument falls back; a
      // genuine refusal (identity mismatch) stays a failure.
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_post', baseArgs);
    return parseSignedFreenetPost(raw);
  } catch {
    return null;
  }
}

/** Inputs for one signed like set (v3 LWW record, docs §10.15). */
export interface SignFreenetLikeSetInput {
  /** The UPDATED full list of liked post ids (after the like/unlike toggle). */
  liked_post_ids: string[];
  /** Last change, epoch milliseconds (primary LWW key). */
  updated_at: number;
  /** Monotonic per-identity counter (secondary LWW key). */
  version: number;
  /**
   * Identity the like belongs to. When provided it is sent to the Rust signer
   * as `expectedAuthorId` (when the installed command supports it) so a TOCTOU
   * identity switch cannot sign another identity's list; an older command that
   * rejects the extra argument falls back to the legacy call.
   */
  expectedAuthorId?: string;
}

/**
 * `freenet_timeline_sign_like_set` — Rust canonicalizes `liked_post_ids`
 * (sorted + deduplicated), builds the canonical payload and signs the LWW
 * record. `null` when the identity is locked, an id is malformed, the list is
 * over the cap, or the IPC failed.
 */
export async function signFreenetLikeSet(
  input: SignFreenetLikeSetInput,
): Promise<FreenetLikeSet | null> {
  if (!identityRuntimeAvailable()) return null;
  const baseArgs = {
    likedPostIds: input.liked_post_ids,
    updatedAt: input.updated_at,
    version: input.version,
  };
  if (
    typeof input.expectedAuthorId === 'string' &&
    input.expectedAuthorId.length > 0
  ) {
    try {
      const raw = await tracedInvoke('freenet_timeline_sign_like_set', {
        ...baseArgs,
        expectedAuthorId: input.expectedAuthorId,
      });
      return parseSignedFreenetLikeSet(raw);
    } catch (error) {
      // ONLY an older command that does not know the `expectedAuthorId`
      // argument falls back to the legacy call. A genuine refusal (e.g. an
      // identity mismatch) must stay a failure, not be retried unguarded.
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_like_set', baseArgs);
    return parseSignedFreenetLikeSet(raw);
  } catch {
    return null;
  }
}

/** Reply of `freenet_identity_host_contracts` (per-identity hosted instances). */
export interface FreenetHostedIdentityContracts {
  authorId: string;
  profileInstanceId: string;
  personInstanceId: string;
  profileHosted: boolean;
  personHosted: boolean;
}

/** Narrow the IPC reply; `null` when it is not a hosted-contracts reply. */
export function parseHostedIdentityContracts(
  raw: unknown,
): FreenetHostedIdentityContracts | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const authorId = optionalString(record.author_id);
  if (authorId === null) return null;
  if (
    typeof record.profile_hosted !== 'boolean' ||
    typeof record.person_hosted !== 'boolean'
  ) {
    return null;
  }
  return {
    authorId,
    profileInstanceId: optionalString(record.profile_instance_id) ?? '',
    personInstanceId: optionalString(record.person_instance_id) ?? '',
    profileHosted: record.profile_hosted,
    personHosted: record.person_hosted,
  };
}

/**
 * `freenet_identity_host_contracts` — host this identity's per-identity
 * instances (profile and person box) in the RUNNING local node.
 *
 * Startup hosting only sees an identity file that already existed; a session
 * that creates or unlocks an identity AFTER node startup has no hosted instance
 * yet, and the first publish would fail. Idempotent (already-hosted instances
 * are left alone) and fail-soft: `null` on any failure, traced, never throws.
 */
export async function hostFreenetIdentityContracts(): Promise<FreenetHostedIdentityContracts | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    const raw = await tracedInvoke('freenet_identity_host_contracts');
    const parsed = parseHostedIdentityContracts(raw);
    trace('identity', 'freenet_identity_contracts_hosted', {
      ok: parsed !== null,
      authorId: parsed?.authorId ?? null,
      profileHosted: parsed?.profileHosted ?? false,
      personHosted: parsed?.personHosted ?? false,
    });
    return parsed;
  } catch (error) {
    trace('identity', 'freenet_identity_contracts_host_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
