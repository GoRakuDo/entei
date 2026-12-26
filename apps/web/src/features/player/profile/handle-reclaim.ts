/**
 * Handle re-claim — one-time startup repair.
 * ---------------------------------------------------------------------------
 * A claim lives in the handle CONTRACT instance, whose id is derived from the
 * bundled contract WASM's code hash. Rebuilding that WASM (e.g. the handle cap
 * moving 64 → 24 bytes) rotates the instance id, and every existing reader's
 * signed claim stays behind in the OLD instance: the profile still says
 * `@yosiakefas`, but the new contract has never seen that name. New accounts
 * use the automatic profile ID (no claim) and the profile editor no longer
 * renames a handle — so without this repair the name stays unclaimed for good.
 *
 * Automatic profile IDs (`YYYYMMDD.NNNNNN`) are NOT registered in the handle
 * contract, so they must never be claimed here. Only a real claimed handle
 * (an existing user's username, or the Discord OAuth app owner's chosen
 * handle) is re-claimed.
 *
 * So on startup, once per session, with an UNLOCKED identity:
 * - skip an automatic profile ID (nothing to reclaim);
 * - read the contract (`fetchHandleOwnership`) for the profile's own handle;
 * - claim it when it reads as free / unclaimed (`claimed: false`, or `null`,
 *   which is both "nothing stored" — exactly the rotated-instance case — and
 *   "could not read"; the claim flow re-reads and is idempotent, so a failed
 *   attempt costs one traced failure and nothing else);
 * - do NOT claim a handle another identity still holds — that is not something
 *   this device can fix, so it is traced as `handle_taken_on_startup` and left
 *   as-is (no toast).
 *
 * Fail-soft on purpose, like the rest of the handle runtime: locked identity,
 * no runtime, offline node or a failing IPC end as a trace entry and never as a
 * throw — Home must paint regardless.
 */
import {
  claimFreenetHandle,
  fetchHandleOwnership,
} from '@/features/timeline/freenet-handle-runtime';
import { fetchFreenetIdentityStatus } from '@/features/timeline/freenet-identity';
import {
  handleIsCanonical,
  type HandleClaimOutcome,
  type HandleOwnership,
} from '@/features/timeline/freenet-handle';
import {
  isAutoProfileId,
  normalizeProfileUsername,
  readLocalProfile,
} from './profile-store';
import { trace } from '@/features/trace/trace-logger';

/** What the startup repair ended as. */
export type HandleReclaimResult =
  | 'claimed'
  | 'already'
  | 'taken'
  | 'failed'
  /** Nothing was attempted (no runtime, locked identity, no canonical handle). */
  | 'skipped';

/** Injectable pieces so the repair can be unit-tested without the runtime. */
export interface HandleReclaimDeps {
  /** The saved profile's username slug (already normalized by the store). */
  readUsername?: () => string;
  /** `freenet_identity_status`; `null` when the identity is unreadable. */
  identityStatus?: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  /** The contract's current ownership, or `null` when unreadable/unclaimed. */
  ownershipOf?: (handle: string) => Promise<HandleOwnership | null>;
  /** Claim `handle` for the unlocked identity. */
  claim?: (handle: string) => Promise<HandleClaimOutcome>;
}

/**
 * Re-claim the profile's own handle once, for the unlocked identity.
 *
 * Returns what happened; the caller never needs the value (Home only awaits it
 * for the trace), but tests and future UI read it.
 */
export async function reclaimProfileHandle(
  deps: HandleReclaimDeps = {},
): Promise<HandleReclaimResult> {
  const readUsername = deps.readUsername ?? (() => readLocalProfile().username);
  const identityStatus = deps.identityStatus ?? fetchFreenetIdentityStatus;
  const ownershipOf = deps.ownershipOf ?? fetchHandleOwnership;
  const claim = deps.claim ?? claimFreenetHandle;

  try {
    // A locked (or absent) identity cannot sign a claim, and reading the
    // contract first would be a wasted round trip — skip without touching the
    // network. Android / plain browsers have no identity runtime at all, which
    // lands here too.
    const status = await identityStatus();
    if (status === null || !status.unlocked || status.authorId === null) {
      trace('profile', 'handle_reclaim_skipped', { reason: 'locked' });
      return 'skipped';
    }

    const handle = normalizeProfileUsername(readUsername());
    if (!handleIsCanonical(handle)) {
      trace('profile', 'handle_reclaim_skipped', { reason: 'no-handle' });
      return 'skipped';
    }
    if (isAutoProfileId(handle)) {
      // Automatic IDs never live in the handle contract.
      trace('profile', 'handle_reclaim_skipped', { reason: 'auto-id' });
      return 'skipped';
    }

    const holder = await ownershipOf(handle);
    if (holder !== null && holder.claimed) {
      if (holder.owner !== status.authorId) {
        // Somebody else holds it: nothing this device can do about it.
        trace('profile', 'handle_taken_on_startup', { handle });
        return 'taken';
      }
      // Still ours: the claim survived, no write needed.
      trace('profile', 'handle_already_claimed_on_startup', { handle });
      return 'already';
    }

    const outcome = await claim(handle);
    if (outcome.status === 'taken') {
      trace('profile', 'handle_taken_on_startup', { handle });
      return 'taken';
    }
    if (outcome.status === 'failed') {
      trace('profile', 'handle_reclaim_failed', { reason: outcome.reason });
      return 'failed';
    }
    trace('profile', 'handle_reclaimed_on_startup', { handle });
    return 'claimed';
  } catch (error) {
    trace('profile', 'handle_reclaim_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/** Module-level latch: the repair runs at most once per page load. */
let reclaimPromise: Promise<HandleReclaimResult> | null = null;

/**
 * Run {@link reclaimProfileHandle} at most once per session and hand every
 * caller the same result (same shape as `adoptSavedDiscordAvatarOnce`): a
 * StrictMode double-invoke stays on one contract read.
 *
 * Note: a `skipped` outcome clears the latch instead of being remembered — it
 * means nothing was attempted (the identity was locked, or no canonical handle
 * exists yet), and the reader can unlock the identity later in the same session
 * without a reload. Every other outcome is remembered: it reached the contract.
 */
export function reclaimProfileHandleOnce(
  deps: HandleReclaimDeps = {},
): Promise<HandleReclaimResult> {
  reclaimPromise ??= reclaimProfileHandle(deps)
    .catch((): HandleReclaimResult => 'failed')
    .then((result) => {
      if (result === 'skipped') reclaimPromise = null;
      return result;
    });
  return reclaimPromise;
}

/** Test-only: drop the session latch. */
export function resetHandleReclaimLatch(): void {
  reclaimPromise = null;
}
