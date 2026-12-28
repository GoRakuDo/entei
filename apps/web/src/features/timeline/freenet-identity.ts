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
import {
  parseFreenetTimelineRecord,
  type FreenetReplyToCopy,
  type FreenetTimelineRecord,
} from './freenet-timeline';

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
  // Strict: only an error that explicitly names the new argument AND says it
  // is unknown/unexpected/invalid may fall back to the legacy call shape.
  return (
    /expectedAuthorId|expected_author_id/i.test(text) &&
    /unknown|unexpected|invalid args|unrecognized|no such/i.test(text)
  );
}

function parseSignedWithAuthorGuard(
  raw: unknown,
  expectedAuthorId: string | undefined,
): FreenetTimelineRecord | null {
  const parsed = parseFreenetTimelineRecord(raw);
  if (parsed === null) return null;
  if (
    typeof expectedAuthorId === 'string' &&
    expectedAuthorId.length > 0 &&
    parsed.author !== expectedAuthorId
  ) {
    // Fail closed: never accept a signature made by a different key.
    return null;
  }
  return parsed;
}

/** Inputs for one signed daily timeline record (post / reply / like / delete / purge). */
export interface SignTimelineRecordInput {
  kind: 'post' | 'reply' | 'like' | 'delete' | 'purge';
  created_at: number;
  name: string;
  handle: string;
  message: string;
  parent?: string | null;
  reply_to_copy?: FreenetReplyToCopy | null;
  expectedAuthorId?: string;
  commentsEnabled?: boolean;
  extra?: Record<string, unknown> | null;
}

/**
 * `freenet_timeline_sign_post` (new daily-record spec) — Rust derives the
 * canonical id, signs the record with `entei timeline record v2` and returns a
 * record re-validated by the contract's own `record_is_valid`.
 *
 * Args mirror `src-tauri/src/freenet_identity.rs` (Tauri camelCase → snake_case):
 * kind / createdAt / name / handle / message / parent / replyToCopy /
 * expectedAuthorId. `replyToCopy` keeps the wire snake_case `created_at` field.
 */
export async function signFreenetTimelineRecord(
  input: SignTimelineRecordInput,
): Promise<FreenetTimelineRecord | null> {
  if (!identityRuntimeAvailable()) return null;
  const name = input.name.trim();
  const handle = input.handle.trim();
  if (name.length === 0 || handle.length === 0) return null;
  const baseArgs: Record<string, unknown> = {
    kind: input.kind,
    createdAt: input.created_at,
    name,
    handle,
    message: input.message,
    parent: input.parent ?? null,
    replyToCopy: input.reply_to_copy ?? null,
  };
  if (input.commentsEnabled !== undefined) {
    baseArgs.commentsEnabled = input.commentsEnabled;
  }
  if (input.extra !== undefined && input.extra !== null) {
    baseArgs.extra = input.extra;
  }
  if (
    typeof input.expectedAuthorId === 'string' &&
    input.expectedAuthorId.length > 0
  ) {
    try {
      const raw = await tracedInvoke('freenet_timeline_sign_post', {
        ...baseArgs,
        expectedAuthorId: input.expectedAuthorId,
      });
      return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
    } catch (error) {
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_post', baseArgs);
    return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
  } catch {
    return null;
  }
}

export interface SignTimelineLikeInput {
  created_at: number;
  parent: string;
  name: string;
  handle: string;
  expectedAuthorId?: string;
  commentsEnabled?: boolean;
  extra?: Record<string, unknown> | null;
}

/**
 * `freenet_timeline_sign_like` — signs an append-only `like` record (fixed
 * message `"like"`, parent = target record id) and returns the wire record.
 */
export async function signFreenetLikeRecord(
  input: SignTimelineLikeInput,
): Promise<FreenetTimelineRecord | null> {
  if (!identityRuntimeAvailable()) return null;
  const name = input.name.trim();
  const handle = input.handle.trim();
  if (name.length === 0 || handle.length === 0) return null;
  const baseArgs: Record<string, unknown> = {
    createdAt: input.created_at,
    parent: input.parent,
    name,
    handle,
  };
  if (input.commentsEnabled !== undefined) {
    baseArgs.commentsEnabled = input.commentsEnabled;
  }
  if (input.extra !== undefined && input.extra !== null) {
    baseArgs.extra = input.extra;
  }
  if (
    typeof input.expectedAuthorId === 'string' &&
    input.expectedAuthorId.length > 0
  ) {
    try {
      const raw = await tracedInvoke('freenet_timeline_sign_like', {
        ...baseArgs,
        expectedAuthorId: input.expectedAuthorId,
      });
      return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
    } catch (error) {
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_like', baseArgs);
    return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
  } catch {
    return null;
  }
}

/**
 * `freenet_timeline_sign_delete` — signs a `delete` tombstone marker
 * (`parent` = target record id, fixed message `"delete"`).
 */
export async function signFreenetDeleteRecord(
  input: SignTimelineDeleteInput,
): Promise<FreenetTimelineRecord | null> {
  if (!identityRuntimeAvailable()) return null;
  const name = input.name.trim();
  const handle = input.handle.trim();
  if (name.length === 0 || handle.length === 0) return null;
  const baseArgs: Record<string, unknown> = {
    createdAt: input.created_at,
    parent: input.parent,
    name,
    handle,
  };
  if (input.commentsEnabled !== undefined) {
    baseArgs.commentsEnabled = input.commentsEnabled;
  }
  if (input.extra !== undefined && input.extra !== null) {
    baseArgs.extra = input.extra;
  }
  if (
    typeof input.expectedAuthorId === 'string' &&
    input.expectedAuthorId.length > 0
  ) {
    try {
      const raw = await tracedInvoke('freenet_timeline_sign_delete', {
        ...baseArgs,
        expectedAuthorId: input.expectedAuthorId,
      });
      return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
    } catch (error) {
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_delete', baseArgs);
    return parseSignedWithAuthorGuard(raw, input.expectedAuthorId);
  } catch {
    return null;
  }
}

export interface SignTimelineDeleteInput {
  created_at: number;
  parent: string;
  name: string;
  handle: string;
  expectedAuthorId?: string;
  commentsEnabled?: boolean;
  extra?: Record<string, unknown> | null;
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
