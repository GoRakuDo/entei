/**
 * Freenet identity backup — runtime wiring (IPC + the WS client).
 * ---------------------------------------------------------------------------
 * `freenet-identity-backup.ts` holds the pure rules and the publish/restore
 * flows; this module supplies them with the real ports:
 *
 * - instance ids come from Rust (`freenet_identity_backup_instance_id`) because
 *   the derivation needs blake3 over the embedded WASM's code hash;
 * - the signed state comes from Rust (`freenet_identity_backup_sign`) — JS
 *   never builds a payload;
 * - the contract code for a PUT comes from Rust
 *   (`freenet_identity_backup_contract_wasm`, base64 of the bundled WASM);
 * - the encrypted blob is exported/imported through Rust
 *   (`freenet_identity_export_backup` / `freenet_identity_import_backup`);
 * - every GET / PUT / UPDATE goes through this app's one WebSocket transport.
 *
 * **Fail-soft on purpose.** No node, a locked identity, an unbundled WASM or a
 * missing Discord id is reported as `null` / `failed` with a trace entry, never
 * a throw: onboarding must keep working on a machine where the local node is
 * not up.
 * ---------------------------------------------------------------------------
 */

import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import {
  exportFreenetIdentityBackup,
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  importFreenetIdentityBackup,
  isUnknownExpectedAuthorArg,
} from './freenet-identity';
import { readDiscordUserId } from '@/features/onboarding/discord-user-id';
import {
  FreenetIdentityBackupClient,
  discordIdIsCanonical,
  publishIdentityBackupWith,
  restoreIdentityBackupWith,
  type FreenetIdentityBackupState,
  type IdentityBackupFlowDeps,
  type IdentityBackupPublishOutcome,
  type IdentityBackupRestoreOutcome,
} from './freenet-identity-backup';

/** One client for the whole session (it reconnects on demand). */
let client: FreenetIdentityBackupClient | null = null;

function backupClient(): FreenetIdentityBackupClient {
  if (client === null) client = new FreenetIdentityBackupClient();
  return client;
}

/** Whether the backup can work at all in this runtime (Tauri: desktop + Android). */
export function identityBackupRuntimeAvailable(): boolean {
  return identityRuntimeAvailable();
}

/**
 * `freenet_identity_backup_instance_id` — the contract instance id for one
 * Discord user id. `null` when the runtime/id is unavailable or non-canonical.
 */
export async function identityBackupInstanceId(discordId: string): Promise<string | null> {
  if (!identityBackupRuntimeAvailable() || !discordIdIsCanonical(discordId)) return null;
  try {
    const raw = await tracedInvoke('freenet_identity_backup_instance_id', { discordId });
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** The bundled identity backup contract WASM bytes, or `null` when not embedded. */
async function backupContractWasm(): Promise<number[] | null> {
  try {
    const raw = await tracedInvoke('freenet_identity_backup_contract_wasm');
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const binary = atob(raw);
    const bytes = new Array<number>(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** The current identity id (`freenet_identity_status`), or `null`. */
async function ownOwnerId(): Promise<string | null> {
  const status = await fetchFreenetIdentityStatus();
  return status?.authorId ?? null;
}

function realDeps(): IdentityBackupFlowDeps & {
  importBlob: (blob: string, password: string) => Promise<boolean>;
} {
  const c = backupClient();
  return {
    instanceIdFor: identityBackupInstanceId,
    ownOwnerId,
    exportBlob: exportFreenetIdentityBackup,
    // The owner is the one resolved at flow start (passed in), never re-read
    // here: re-reading would let an identity switch mid-flow turn the guard
    // into a no-op.
    signBackup: async (discordId, blob, version, updatedAt, expectedAuthorId) => {
      const baseArgs = { discordId, blob, version, updatedAt };
      if (expectedAuthorId.length > 0) {
        try {
          const raw = await tracedInvoke('freenet_identity_backup_sign', {
            ...baseArgs,
            expectedAuthorId,
          });
          return raw !== null && typeof raw === 'object'
            ? (raw as FreenetIdentityBackupState)
            : null;
        } catch (error) {
          if (!isUnknownExpectedAuthorArg(error)) return null;
        }
      }
      try {
        const raw = await tracedInvoke('freenet_identity_backup_sign', baseArgs);
        return raw !== null && typeof raw === 'object'
          ? (raw as FreenetIdentityBackupState)
          : null;
      } catch {
        return null;
      }
    },
    contractWasm: backupContractWasm,
    getState: (instanceId) => c.getBackupState(instanceId),
    putInstance: (instanceId, wasm, parameters) =>
      c.putBackupInstance(instanceId, wasm, parameters),
    publishState: (instanceId, state) => c.publishBackupState(instanceId, state),
    trace: (event, data) => trace('identity', event, data ?? {}),
    importBlob: async (blob, password) => {
      const status = await importFreenetIdentityBackup(blob, password);
      return status.authorId !== null;
    },
  };
}

/**
 * The stored backup for `discordId`, or `null` when there is none (or the node
 * cannot be reached). Used by onboarding to decide "Welcome back from the
 * backup" vs "new account".
 */
export async function fetchIdentityBackup(
  discordId: string,
): Promise<FreenetIdentityBackupState | null> {
  if (!identityBackupRuntimeAvailable()) return null;
  const instanceId = await identityBackupInstanceId(discordId);
  if (instanceId === null) return null;
  return backupClient().getBackupState(instanceId);
}

/**
 * Publish this device's encrypted identity under the Discord user id that is
 * stored on this device (see `discord-user-id.ts`).
 *
 * No Discord id stored → nothing to do. Fail-soft: never throws.
 */
export async function publishStoredIdentityBackup(): Promise<IdentityBackupPublishOutcome> {
  if (!identityBackupRuntimeAvailable()) return { status: 'failed', reason: 'unavailable' };
  const discordId = readDiscordUserId();
  if (discordId === null) return { status: 'failed', reason: 'no-discord-id' };
  try {
    return await publishIdentityBackupWith(discordId, realDeps());
  } catch {
    return { status: 'failed', reason: 'unexpected' };
  }
}

/**
 * Restore this device's identity from the Discord-keyed backup. Fail-soft:
 * never throws.
 */
export async function restoreIdentityFromBackup(
  discordId: string,
  password: string,
): Promise<IdentityBackupRestoreOutcome> {
  if (!identityBackupRuntimeAvailable()) return { status: 'failed', reason: 'unavailable' };
  try {
    return await restoreIdentityBackupWith(discordId, password, realDeps());
  } catch {
    return { status: 'failed', reason: 'unexpected' };
  }
}
