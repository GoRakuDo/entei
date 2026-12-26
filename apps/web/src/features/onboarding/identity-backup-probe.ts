/**
 * Fresh-device identity backup probe with a three-way outcome.
 * ---------------------------------------------------------------------------
 * `fetchIdentityBackup` (the runtime fail-soft read) collapses "no backup was
 * published" and "the node could not be reached / the GET failed" into the
 * same `null`. Onboarding must tell them apart: treating a transient failure
 * as "no backup" would send the reader into account creation and mint a
 * SECOND identity for a Discord id that already has one backed up.
 *
 * This probe keeps the failure reason from the same backup client:
 *   - `found`   → a backup state exists (restore path)
 *   - `missing` → the node answered and the contract has no state (new path)
 *   - `failed`  → no runtime, no instance id, offline, timeout or any other
 *                 error (the reader gets retry / continue-without-backup)
 */
import { FreenetWsApi } from '@freenetorg/freenet-stdlib';
import {
  FreenetIdentityBackupClient,
  type FreenetIdentityBackupState,
} from '@/features/timeline/freenet-identity-backup';
import {
  identityBackupInstanceId,
  identityBackupRuntimeAvailable,
} from '@/features/timeline/freenet-identity-backup-runtime';

export type IdentityBackupProbeResult =
  | { status: 'found'; state: FreenetIdentityBackupState }
  | { status: 'missing' }
  | { status: 'failed' };

/** Error text the stdlib rejects a GET with when the contract is not hosted. */
const CONTRACT_NOT_FOUND = 'Contract not found';

const textDecoder = new TextDecoder();

/**
 * True only for the states that mean "nothing was published yet": no bytes at
 * all, or the contract's own `null` initial state. Any other payload that
 * failed to parse is CORRUPT — reported as `failed`, never as `missing`
 * (creating a second identity over a damaged backup is exactly what the
 * three-way probe exists to prevent).
 */
function isAbsentBackupState(bytes: number[] | Uint8Array | null | undefined): boolean {
  // Mirrors `decodeBytes` + `parseFreenetIdentityBackupStateBytes` in
  // `freenet-identity-backup.ts` exactly: NUL padding stripped, trimmed, and
  // empty / `null` are the contract's own "nothing published yet" values.
  if (bytes === null || bytes === undefined) return true;
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const text = textDecoder.decode(view).replace(/\x00/g, '').trim();
  return text.length === 0 || text === 'null';
}

export async function probeIdentityBackup(
  discordId: string,
): Promise<IdentityBackupProbeResult> {
  try {
    if (!identityBackupRuntimeAvailable()) return { status: 'failed' };
    const instanceId = await identityBackupInstanceId(discordId);
    if (instanceId === null) return { status: 'failed' };

    let getFailure: 'not-found' | 'error' | null = null;
    let rawState: number[] | Uint8Array | null = null;
    const client = new FreenetIdentityBackupClient({
      createConnection: (url, handler) => {
        const api = new FreenetWsApi(new URL(url), handler, '');
        return {
          get: async (request) => {
            try {
              const response = await api.get(request);
              getFailure = null;
              rawState = (response.state ?? null) as number[] | Uint8Array | null;
              return response;
            } catch (error) {
              getFailure =
                error instanceof Error && error.message === CONTRACT_NOT_FOUND
                  ? 'not-found'
                  : 'error';
              throw error;
            }
          },
          put: (request) => api.put(request),
          update: (request) => api.update(request),
          disconnect: (request) => api.disconnect(request),
        };
      },
    });
    try {
      const state = await client.getBackupState(instanceId);
      if (state !== null) return { status: 'found', state };
      // No parsed state: the reason decides missing vs failed.
      if (!client.isConnected || getFailure === 'error') return { status: 'failed' };
      if (getFailure === 'not-found') return { status: 'missing' };
      return isAbsentBackupState(rawState) ? { status: 'missing' } : { status: 'failed' };
    } finally {
      client.disconnect();
    }
  } catch {
    return { status: 'failed' };
  }
}
