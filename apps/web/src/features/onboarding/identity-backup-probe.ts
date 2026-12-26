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

export async function probeIdentityBackup(
  discordId: string,
): Promise<IdentityBackupProbeResult> {
  try {
    if (!identityBackupRuntimeAvailable()) return { status: 'failed' };
    const instanceId = await identityBackupInstanceId(discordId);
    if (instanceId === null) return { status: 'failed' };

    let getFailure: 'not-found' | 'error' | null = null;
    const client = new FreenetIdentityBackupClient({
      createConnection: (url, handler) => {
        const api = new FreenetWsApi(new URL(url), handler, '');
        return {
          get: async (request) => {
            try {
              const response = await api.get(request);
              getFailure = null;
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
      if (client.isConnected && getFailure !== 'error') return { status: 'missing' };
      return { status: 'failed' };
    } finally {
      client.disconnect();
    }
  } catch {
    return { status: 'failed' };
  }
}
