/**
 * First-run onboarding gate (Tauri: desktop and Android).
 * ---------------------------------------------------------------------------
 * A desktop launch with no Freenet identity has nothing to show on Home: the
 * timeline is a Freenet social surface, so the reader is sent to `/onboarding/`
 * before the feed ever paints. The guard is the same on every Home mount, so
 * leaving onboarding without completing it (browser Back, a typed URL) simply
 * lands on onboarding again. There is no skip, no first-run flag, and no
 * storage involved: the identity file on disk IS the completion state.
 *
 * Android is Tauri too (Rule #2694) and runs the same Freenet identity
 * runtime, so the gate applies there as well; plain browsers keep their dev
 * feed untouched.
 */
import {
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  type FreenetIdentityStatus,
} from '@/features/timeline/freenet-identity';

export const ONBOARDING_PATH = '/onboarding/';

export interface OnboardingGateInput {
  /** Whether this runtime can own an identity (Tauri: desktop and Android). */
  runtimeAvailable: boolean;
  /** The `freenet_identity_status()` reply, or `null` when it could not be read. */
  status: Pick<FreenetIdentityStatus, 'exists'> | null;
}

/**
 * Pure gate: redirect only when the runtime applies and the identity is
 * CONFIRMED absent. A failed probe (`null`) fails open — a broken IPC call
 * must not trap the reader in a redirect loop.
 */
export function shouldRedirectToOnboarding(input: OnboardingGateInput): boolean {
  if (!input.runtimeAvailable) return false;
  if (input.status === null) return false;
  return input.status.exists === false;
}

/** Resolve the gate for this Home mount (one status IPC round trip). */
export async function resolveOnboardingRedirect(): Promise<boolean> {
  if (!identityRuntimeAvailable()) return false;
  const status = await fetchFreenetIdentityStatus();
  return shouldRedirectToOnboarding({
    runtimeAvailable: true,
    status,
  });
}
