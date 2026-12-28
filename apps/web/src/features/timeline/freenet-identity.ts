/**
 * Freenet identity IPC — the web half of `src-tauri/src/freenet_identity.rs`.
 * ---------------------------------------------------------------------------
 * The local identity is a 32-byte master seed sealed on disk (Argon2id +
 * XChaCha20-Poly1305). Its unlock password NEVER goes through `tracedInvoke`:
 * `tracedInvoke` writes its arguments into the trace journal, so the two
 * password-bearing commands (`freenet_identity_create`, `freenet_identity_unlock`)
 * are called through the raw Tauri `invoke` here instead. The Rust side never
 * journals those arguments either.
 *
 * The seed itself never crosses IPC in either direction: the commands return
 * only `IdentityStatus` (exists / unlocked / authorId / pubkeyHex). These six
 * local device-key commands are the surviving Freenet-era identity surface;
 * all network/contract commands were removed with Freenet.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';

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
  /** Profile contract instance id — legacy field, always `null`. */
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
 * Whether this runtime can own a local identity.
 *
 * Desktop and Android both run the same in-process Rust identity commands
 * (Rule #2694: Android is Tauri too, so `isTauri()` is the whole condition —
 * no platform split).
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
