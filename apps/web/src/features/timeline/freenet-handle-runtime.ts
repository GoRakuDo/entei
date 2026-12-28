/**
 * Freenet handles — runtime wiring (IPC + the WS client).
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.13.
 *
 * `freenet-handle.ts` holds the pure rules and the claim/release flows
 * (`claimHandleWith` / `releaseHandleWith`) plus the WS client; this module is
 * the thin glue that supplies them with the real ports:
 *
 * - instance ids come from Rust (`freenet_handle_instance_id`) because the
 *   derivation needs blake3 over the embedded WASM's code hash;
 * - the signed state comes from Rust (`freenet_handle_sign_claim` /
 *   `freenet_handle_sign_release`) — JS never builds a payload;
 * - the contract code for a PUT comes from Rust (`freenet_handle_contract_wasm`,
 *   base64 of the bundled WASM);
 * - every GET / PUT / UPDATE goes through this app's one WebSocket transport
 *   (`FreenetHandleClient`, same wire protocol as `FreenetProfileClient`).
 *
 * **Fail-soft on purpose.** No node, a locked identity or an unbundled WASM is
 * reported as `null` / `failed` with a trace entry, never a throw: onboarding
 * must keep working on a machine where the local node is not up. The one
 * outcome onboarding ACTS on is `taken` — a handle held by another identity
 * whose claim is still active — because that is the only one the reader can fix
 * (pick another name).
 * ---------------------------------------------------------------------------
 */

import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import {
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  isUnknownExpectedAuthorArg,
} from './freenet-identity';
import {
  FreenetHandleClient,
  claimHandleWith,
  handleIsCanonical,
  handleOwnershipOf,
  releaseHandleWith,
  type FreenetHandleState,
  type HandleClaimOutcome,
  type HandleFlowDeps,
  type HandleOwnership,
  type HandleReleaseOutcome,
} from './freenet-handle';

/** One client for the whole session (it reconnects on demand). */
let client: FreenetHandleClient | null = null;

function handleClient(): FreenetHandleClient {
  if (client === null) client = new FreenetHandleClient();
  return client;
}

/** Whether handles can be resolved at all in this runtime (Tauri: desktop + Android). */
export function handleRuntimeAvailable(): boolean {
  return identityRuntimeAvailable();
}

/**
 * `freenet_handle_instance_id` — the contract instance id for one handle.
 *
 * `null` when the runtime/handle is unavailable: a non-canonical handle has no
 * instance at all (the contract refuses those parameters), so the caller must
 * normalize first with `normalizeProfileUsername`.
 */
export async function freenetHandleInstanceId(handle: string): Promise<string | null> {
  if (!handleRuntimeAvailable() || !handleIsCanonical(handle)) return null;
  try {
    const raw = await tracedInvoke('freenet_handle_instance_id', { handle });
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** The bundled handle contract WASM bytes, or `null` when it was not embedded. */
async function handleContractWasm(): Promise<number[] | null> {
  try {
    const raw = await tracedInvoke('freenet_handle_contract_wasm');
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

/** Sign through Rust; `null` on any IPC failure (traced by the flow). */
async function signViaIpc(
  command: 'freenet_handle_sign_claim' | 'freenet_handle_sign_release',
  handle: string,
  claimedAt: number,
  expectedAuthorId: string | null,
): Promise<FreenetHandleState | null> {
  const baseArgs = { handle, claimedAt };
  if (expectedAuthorId !== null && expectedAuthorId.length > 0) {
    try {
      const raw = await tracedInvoke(command, {
        ...baseArgs,
        expectedAuthorId,
      });
      return raw !== null && typeof raw === 'object'
        ? (raw as FreenetHandleState)
        : null;
    } catch (error) {
      // Only an older command that does not accept the argument falls back.
      if (!isUnknownExpectedAuthorArg(error)) return null;
    }
  }
  try {
    const raw = await tracedInvoke(command, baseArgs);
    return raw !== null && typeof raw === 'object' ? (raw as FreenetHandleState) : null;
  } catch {
    return null;
  }
}

function realDeps(): HandleFlowDeps {
  const c = handleClient();
  return {
    instanceIdFor: freenetHandleInstanceId,
    ownOwnerId,
    // The owner is the one resolved at flow start (passed in), never re-read
    // here: re-reading would let an identity switch mid-flow turn the guard
    // into a no-op.
    signClaim: (handle, claimedAt, expectedAuthorId) =>
      signViaIpc(
        'freenet_handle_sign_claim',
        handle,
        claimedAt,
        expectedAuthorId,
      ),
    signRelease: (handle, claimedAt, expectedAuthorId) =>
      signViaIpc(
        'freenet_handle_sign_release',
        handle,
        claimedAt,
        expectedAuthorId,
      ),
    contractWasm: handleContractWasm,
    getState: (instanceId) => c.getHandleState(instanceId),
    putInstance: (instanceId, wasm, parameters) =>
      c.putHandleInstance(instanceId, wasm, parameters),
    publishState: (instanceId, state) => c.publishHandleState(instanceId, state),
    trace: (event, data) => trace('handle', event, data ?? {}),
  };
}

/**
 * Who currently holds `handle`, from a real GET on the handle contract.
 *
 * `null` means "could not be read" (no node, instance not hosted here, offline):
 * callers must treat that as UNKNOWN, not as "free". A released handle reads as
 * `{ owner, claimed: false }`; an unclaimed one (no state) reads as `null` too,
 * which is exactly the "free" answer onboarding needs.
 */
export async function fetchHandleOwnership(
  handle: string,
): Promise<HandleOwnership | null> {
  if (!handleRuntimeAvailable()) return null;
  const instanceId = await freenetHandleInstanceId(handle);
  if (instanceId === null) return null;
  const state = await handleClient().getHandleState(instanceId);
  return handleOwnershipOf(state);
}

/**
 * Claim `handle` for the unlocked identity (see `claimHandleWith`).
 *
 * Fail-soft: unavailable runtime, a non-canonical handle, a locked identity or
 * an unreachable node all come back as `failed`, never as a throw.
 */
export async function claimFreenetHandle(handle: string): Promise<HandleClaimOutcome> {
  if (!handleRuntimeAvailable()) return { status: 'failed', reason: 'unavailable' };
  return claimHandleWith(handle, realDeps());
}

/**
 * Release `handle` so another identity can claim it (see `releaseHandleWith`).
 */
export async function releaseFreenetHandle(handle: string): Promise<HandleReleaseOutcome> {
  if (!handleRuntimeAvailable()) return { status: 'failed', reason: 'unavailable' };
  return releaseHandleWith(handle, realDeps());
}

/** Why a handle rename ended the way it did. */
export type HandleRenameOutcome =
  | { status: 'renamed'; previousHandle: string; handle: string; owner: string }
  | { status: 'taken'; owner: string }
  | {
      status: 'failed';
      reason: string;
      previousHandlePreserved: boolean;
      /** Set when the NEW handle was already claimed but the old release failed. */
      claimedHandle?: string;
    };

/**
 * Rename a handle: claim `newHandle` first, and only AFTER the claim is
 * confirmed release `oldHandle`. A failed/taken claim returns an error and
 * NEVER releases the old handle, so a rename can never leave the identity
 * without a handle. `authorId` (when given) pins the owner used as the sign
 * guard so an identity switch mid-flow is refused by Rust instead of
 * retargeting.
 *
 * `depsOverride` exists for tests; production callers use `realDeps()`.
 */
export async function renameFreenetHandle(
  oldHandle: string,
  newHandle: string,
  authorId?: string | null,
  depsOverride?: HandleFlowDeps,
): Promise<HandleRenameOutcome> {
  if (depsOverride === undefined && !handleRuntimeAvailable()) {
    return { status: 'failed', reason: 'unavailable', previousHandlePreserved: true };
  }
  if (!handleIsCanonical(oldHandle) || !handleIsCanonical(newHandle)) {
    trace('handle', 'freenet_handle_rename_skipped', { reason: 'non-canonical' });
    return { status: 'failed', reason: 'non-canonical', previousHandlePreserved: true };
  }
  if (oldHandle === newHandle) {
    return { status: 'failed', reason: 'same-handle', previousHandlePreserved: true };
  }
  const ownerGuard = typeof authorId === 'string' && authorId.length > 0 ? authorId : null;
  if (ownerGuard !== null && depsOverride === undefined) {
    const status = await fetchFreenetIdentityStatus();
    if (status === null || status.authorId !== ownerGuard) {
      trace('handle', 'freenet_handle_rename_identity_mismatch', {});
      return { status: 'failed', reason: 'identity-mismatch', previousHandlePreserved: true };
    }
    if (!status.unlocked) {
      return { status: 'failed', reason: 'locked', previousHandlePreserved: true };
    }
  }
  const baseDeps = depsOverride ?? realDeps();
  const flowDeps: HandleFlowDeps =
    ownerGuard !== null
      ? { ...baseDeps, ownOwnerId: async () => ownerGuard }
      : baseDeps;
  const claim = await claimHandleWith(newHandle, flowDeps);
  if (claim.status === 'taken') {
    trace('handle', 'freenet_handle_rename_taken', { owner: claim.owner });
    return { status: 'taken', owner: claim.owner };
  }
  if (claim.status !== 'claimed') {
    trace('handle', 'freenet_handle_rename_claim_failed', { reason: claim.reason });
    return {
      status: 'failed',
      reason: `claim-${claim.reason}`,
      previousHandlePreserved: true,
    };
  }
  const release = await releaseHandleWith(oldHandle, flowDeps);
  if (
    release.status === 'released' ||
    (release.status === 'failed' && release.reason === 'not-claimed')
  ) {
    trace('handle', 'freenet_handle_rename', {
      previousHandle: oldHandle,
      handle: newHandle,
      owner: claim.owner,
    });
    return {
      status: 'renamed',
      previousHandle: oldHandle,
      handle: newHandle,
      owner: claim.owner,
    };
  }
  trace('handle', 'freenet_handle_rename_release_failed', {
    reason: release.status === 'failed' ? release.reason : release.status,
    claimedHandle: newHandle,
  });
  return {
    status: 'failed',
    reason: release.status === 'failed' ? `release-${release.reason}` : `release-${release.status}`,
    previousHandlePreserved: true,
    // Partial success: the caller must know the new handle is already claimed
    // (so it is not left dangling/orphaned without attention).
    claimedHandle: newHandle,
  };
}
