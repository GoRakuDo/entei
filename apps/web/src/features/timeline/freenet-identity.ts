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
import { isAndroid, isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';
import { parseSignedFreenetPost, type FreenetPost } from './freenet-timeline';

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
 * Android is checked BEFORE `isTauri()` (Rule #2694): it is Tauri too, but ①
 * ships the desktop identity path only.
 */
export function identityRuntimeAvailable(): boolean {
  return isTauri() && !isAndroid();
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

/** `freenet_identity_lock` — zeroizes the in-memory seed. */
export async function lockFreenetIdentity(): Promise<FreenetIdentityStatus | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    return parseIdentityStatus(await tracedInvoke('freenet_identity_lock'));
  } catch {
    return null;
  }
}

/** Inputs for one signed post (all public — the message is about to be public). */
export interface SignTimelinePostInput {
  created_at: number;
  handle: string;
  message: string;
}

/**
 * `freenet_timeline_sign_post` — Rust computes the canonical id and payload,
 * signs it, and hands back the complete wire post. `null` means the post could
 * not be signed (locked identity, over-cap input, IPC failure).
 */
export async function signFreenetPost(
  input: SignTimelinePostInput,
): Promise<FreenetPost | null> {
  if (!identityRuntimeAvailable()) return null;
  try {
    const raw = await tracedInvoke('freenet_timeline_sign_post', {
      createdAt: input.created_at,
      handle: input.handle,
      message: input.message,
    });
    return parseSignedFreenetPost(raw);
  } catch {
    return null;
  }
}
