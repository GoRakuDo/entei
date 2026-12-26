/**
 * Handle re-claim — one-time startup repair.
 * ---------------------------------------------------------------------------
 * A contract rebuild rotates the handle instance id, so an existing reader's
 * claim stays behind in the old instance and the new one reads as unclaimed.
 * Home repairs that once per session:
 * - unclaimed (no state) → the saved handle is claimed again
 * - released (`claimed: false`) → claimed again
 * - held by another identity → NOT claimed, only `handle_taken_on_startup`
 * - already ours → no write at all
 * - locked identity / unreadable status → no contract read, no claim
 * - a throwing claim stays fail-soft (`failed`, never a throw)
 * - the once-per-session wrapper shares one run (and one contract read)
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  reclaimProfileHandle,
  reclaimProfileHandleOnce,
  resetHandleReclaimLatch,
  type HandleReclaimDeps,
} from '@/features/player/profile/handle-reclaim';
import { setLocalProfileNameAndUsername } from '@/features/player/profile/profile-store';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';

const AUTO_ID = '20261226.000123';

const SELF = 'SELF_OWNER';
const OTHER = 'OTHER_OWNER';
const HANDLE = 'yosiakefas';

function unlockedStatus(authorId: string | null = SELF) {
  return { unlocked: true, authorId };
}

function fakeDeps(overrides: Partial<HandleReclaimDeps> = {}): HandleReclaimDeps {
  return {
    readUsername: () => HANDLE,
    identityStatus: async () => unlockedStatus(),
    ownershipOf: async () => null,
    claim: async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }),
    ...overrides,
  };
}

function traced(event: string): boolean {
  return getTraceRecent().some((entry) => entry.event === event);
}

beforeEach(() => {
  localStorage.clear();
  setLocalProfileNameAndUsername('Yosia Kefasu', HANDLE);
  resetTraceState();
  resetHandleReclaimLatch();
});

describe('reclaimProfileHandle', () => {
  it('claims the saved handle when the contract has nothing stored', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    expect(await reclaimProfileHandle(fakeDeps({ claim }))).toBe('claimed');
    expect(claim).toHaveBeenCalledWith(HANDLE);
    expect(traced('handle_reclaimed_on_startup')).toBe(true);
  });

  it('re-claims a released handle (`claimed: false`)', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({ ownershipOf: async () => ({ owner: OTHER, claimed: false }), claim }),
    );

    expect(result).toBe('claimed');
    expect(claim).toHaveBeenCalledWith(HANDLE);
  });

  it('never claims a handle another identity holds — traces only', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({ ownershipOf: async () => ({ owner: OTHER, claimed: true }), claim }),
    );

    expect(result).toBe('taken');
    expect(claim).not.toHaveBeenCalled();
    expect(traced('handle_taken_on_startup')).toBe(true);
  });

  it('does not write when the claim is already ours', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({ ownershipOf: async () => ({ owner: SELF, claimed: true }), claim }),
    );

    expect(result).toBe('already');
    expect(claim).not.toHaveBeenCalled();
    expect(traced('handle_already_claimed_on_startup')).toBe(true);
  });

  it('reports a taken handle when the claim loses the race', async () => {
    const result = await reclaimProfileHandle(
      fakeDeps({ claim: async () => ({ status: 'taken' as const, owner: OTHER }) }),
    );

    expect(result).toBe('taken');
    expect(traced('handle_taken_on_startup')).toBe(true);
  });

  it('does nothing while the identity is locked', async () => {
    const ownershipOf = vi.fn(async () => null);
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({
        identityStatus: async () => ({ unlocked: false, authorId: null }),
        ownershipOf,
        claim,
      }),
    );

    expect(result).toBe('skipped');
    expect(ownershipOf).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(traced('handle_reclaim_skipped')).toBe(true);
  });

  it('does nothing when the identity status is unreadable (offline / no runtime)', async () => {
    const ownershipOf = vi.fn(async () => null);
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({ identityStatus: async () => null, ownershipOf, claim }),
    );

    expect(result).toBe('skipped');
    expect(ownershipOf).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('skips a profile whose username is not a canonical handle', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(fakeDeps({ readUsername: () => '', claim }));

    expect(result).toBe('skipped');
    expect(claim).not.toHaveBeenCalled();
    expect(traced('handle_reclaim_skipped')).toBe(true);
  });

  it('skips an automatic profile ID — it is never registered in the handle contract', async () => {
    const ownershipOf = vi.fn(async () => null);
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    const result = await reclaimProfileHandle(
      fakeDeps({ readUsername: () => AUTO_ID, ownershipOf, claim }),
    );

    expect(result).toBe('skipped');
    expect(ownershipOf).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(
      getTraceRecent().some(
        (entry) =>
          entry.event === 'handle_reclaim_skipped' && entry.data?.reason === 'auto-id',
      ),
    ).toBe(true);
  });

  it('still reclaims a non-automatic existing username', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));
    expect(
      await reclaimProfileHandle(fakeDeps({ readUsername: () => 'yosiakefas', claim })),
    ).toBe('claimed');
    expect(claim).toHaveBeenCalledWith('yosiakefas');
  });

  it('stays fail-soft when the claim throws or fails', async () => {
    const throwing = await reclaimProfileHandle(
      fakeDeps({
        claim: async () => {
          throw new Error('IPC exploded');
        },
      }),
    );
    const failed = await reclaimProfileHandle(
      fakeDeps({ claim: async () => ({ status: 'failed' as const, reason: 'no-node' }) }),
    );

    expect(throwing).toBe('failed');
    expect(failed).toBe('failed');
    expect(traced('handle_reclaim_failed')).toBe(true);
  });
});

describe('reclaimProfileHandleOnce', () => {
  it('runs at most once per session and shares the result', async () => {
    const ownershipOf = vi.fn(async () => null);
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));
    const deps = fakeDeps({ ownershipOf, claim });

    const first = reclaimProfileHandleOnce(deps);
    const second = reclaimProfileHandleOnce(deps);

    expect(await first).toBe('claimed');
    expect(await second).toBe('claimed');
    expect(ownershipOf).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('does not remember a skip, so a later unlock in the session still reclaims', async () => {
    const claim = vi.fn(async (handle: string) => ({
      status: 'claimed' as const,
      owner: SELF,
      state: { handle } as never,
    }));

    expect(
      await reclaimProfileHandleOnce(
        fakeDeps({
          identityStatus: async () => ({ unlocked: false, authorId: null }),
          claim,
        }),
      ),
    ).toBe('skipped');
    expect(claim).not.toHaveBeenCalled();

    expect(await reclaimProfileHandleOnce(fakeDeps({ claim }))).toBe('claimed');
    expect(claim).toHaveBeenCalledWith(HANDLE);
  });
});
