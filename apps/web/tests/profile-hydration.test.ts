/**
 * Account profile → local profile cache hydration.
 * ---------------------------------------------------------------------------
 * The profile (display name / @username / avatar) belongs to the identity
 * account; the device-local profile is only a cache. On unlock/restore the
 * account profile is always fetched and reflected into the local cache, even
 * when the local cache holds a legacy `Kitsune-XXXX` placeholder or an older
 * value. Fail-soft when no account profile can be resolved.
 */
import { describe, expect, it } from 'bun:test';
import { hydrateOwnLocalProfile } from '@/features/timeline/freenet-profile-runtime';

function harness(options: {
  authorId?: string | null;
  display?: { name: string; handle: string } | null;
  avatar?: string | null;
}) {
  const applied: Array<{ kind: string; name?: string; username?: string; avatar?: string }> = [];
  const traces: string[] = [];
  const deps = {
    readOwnAuthorId: async () => options.authorId ?? null,
    resolveOwnDisplay: async () => options.display ?? null,
    resolveOwnAvatar: async () => options.avatar ?? null,
    applyNameAndUsername: (name: string, username: string) => {
      applied.push({ kind: 'name', name, username });
    },
    applyAvatar: (avatar: string) => {
      applied.push({ kind: 'avatar', avatar });
    },
    trace: (event: string) => traces.push(event),
  };
  return { deps, applied, traces };
}

describe('hydrateOwnLocalProfile', () => {
  it('always overwrites the local cache with the account profile (name, username, avatar)', async () => {
    // Even when the local profile already had a (stale) name, the account wins.
    const { deps, applied, traces } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosiakefas' },
      avatar: 'data:image/png;base64,AAAA',
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'name', name: 'Yosia', username: 'yosiakefas' },
      { kind: 'avatar', avatar: 'data:image/png;base64,AAAA' },
    ]);
    expect(traces).toEqual(['freenet_profile_local_hydrated']);
  });

  it('replaces a legacy random placeholder name with the account name', async () => {
    // The local cache may still hold `Kitsune-XXXX` from an older build; the
    // account profile is the truth and overwrites it.
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosiakefas' },
      avatar: null,
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'name', name: 'Yosia', username: 'yosiakefas' },
    ]);
  });

  it('never copies a placeholder display name from the account', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Kitsune-LJSV', handle: '@yosiakefas' },
      avatar: null,
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'name', name: 'yosiakefas', username: 'yosiakefas' },
    ]);
  });

  it('does nothing (fail-soft) when the identity or account profile is unavailable', async () => {
    const noIdentity = harness({ authorId: null, display: { name: 'Yosia', handle: '@yosia' } });
    expect(await hydrateOwnLocalProfile(noIdentity.deps)).toBe(false);
    expect(noIdentity.applied).toEqual([]);

    const noProfile = harness({ authorId: 'SELF', display: null });
    expect(await hydrateOwnLocalProfile(noProfile.deps)).toBe(false);
    expect(noProfile.applied).toEqual([]);
  });
});
