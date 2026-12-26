/**
 * Account profile → local profile cache hydration.
 * ---------------------------------------------------------------------------
 * The profile (display name / @username / bio / avatar) belongs to the identity
 * account; the device-local profile is only a cache. On unlock/restore the
 * account profile is reflected into the local cache in ONE write, even when the
 * local cache holds a legacy `Kitsune-XXXX` placeholder or an older value.
 * Unpublished local edits are protected, and the whole rule is fail-soft when no
 * account profile can be resolved.
 */
import { describe, expect, it } from 'bun:test';
import {
  accountAvatarSupersedesLocal,
  hydrateOwnLocalProfile,
} from '@/features/timeline/freenet-profile-runtime';

const BUNDLED = '/avatars/7.webp';

function harness(options: {
  authorId?: string | null;
  display?: {
    name: string;
    handle: string;
    bio?: string;
    hasAvatar?: boolean;
    fetchedAt?: number;
  } | null;
  avatar?: string | null;
  pinnedHandle?: string | null;
  shouldResetAvatar?: boolean;
  localAvatarEditedAt?: number;
  unpublishedLocalEdits?: boolean | (() => boolean);
  onResolveDisplay?: () => void;
}) {
  const applied: Array<
    | { kind: 'profile'; name: string; username: string; bio?: string; avatar?: string }
    | { kind: 'handle'; handle: string }
  > = [];
  const traces: string[] = [];
  const isUnpublished = (): boolean =>
    typeof options.unpublishedLocalEdits === 'function'
      ? options.unpublishedLocalEdits()
      : (options.unpublishedLocalEdits ?? false);
  const deps = {
    readOwnAuthorId: async () => options.authorId ?? null,
    resolveOwnDisplay: async () => {
      options.onResolveDisplay?.();
      return options.display ?? null;
    },
    resolveOwnAvatar: async () => options.avatar ?? null,
    applyHydratedProfile: (update: {
      name: string;
      username: string;
      bio?: string;
      avatar?: string;
    }) => {
      applied.push({ kind: 'profile', ...update });
    },
    hasUnpublishedLocalEdits: isUnpublished,
    readPinnedHandle: () => options.pinnedHandle ?? null,
    updatePinnedHandle: (_authorId: string, handle: string) => {
      applied.push({ kind: 'handle', handle });
    },
    shouldResetAvatar: () => options.shouldResetAvatar ?? false,
    localAvatarEditedAt: () => options.localAvatarEditedAt ?? 0,
    bundledAvatar: () => BUNDLED,
    trace: (event: string) => traces.push(event),
  };
  return { deps, applied, traces };
}

describe('hydrateOwnLocalProfile', () => {
  it('applies the account profile (name, username, bio, avatar) in ONE write', async () => {
    const { deps, applied, traces } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosiakefas', bio: 'learning Japanese', hasAvatar: true },
      avatar: 'data:image/png;base64,AAAA',
      pinnedHandle: '@yosiakefas',
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    // Exactly one profile write (no separate name/bio/avatar writes).
    expect(applied).toEqual([
      {
        kind: 'profile',
        name: 'Yosia',
        username: 'yosiakefas',
        bio: 'learning Japanese',
        avatar: 'data:image/png;base64,AAAA',
      },
    ]);
    expect(traces).toEqual(['freenet_profile_local_hydrated']);
  });

  it('replaces a legacy random placeholder name with the account name', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosiakefas', bio: 'bio', hasAvatar: true },
      avatar: null,
      pinnedHandle: '@yosiakefas',
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'profile', name: 'Yosia', username: 'yosiakefas', bio: 'bio' },
    ]);
  });

  it('never copies a placeholder display name from the account', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Kitsune-LJSV', handle: '@yosiakefas', bio: 'bio', hasAvatar: true },
      avatar: null,
      pinnedHandle: '@yosiakefas',
    });

    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'profile', name: 'yosiakefas', username: 'yosiakefas', bio: 'bio' },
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

  it('syncs the pinned identity handle when another device renamed the account', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@new_name', bio: '', hasAvatar: true },
      avatar: null,
      pinnedHandle: '@old_name',
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toContainEqual({ kind: 'handle', handle: '@new_name' });

    // Same pin → no redundant repin.
    const same = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@new_name', bio: '', hasAvatar: true },
      pinnedHandle: '@new_name',
    });
    expect(await hydrateOwnLocalProfile(same.deps)).toBe(true);
    expect(same.applied.some((entry) => entry.kind === 'handle')).toBe(false);
  });

  it('mirrors an empty account bio (so a save cannot wipe it) and a non-empty one', async () => {
    const cleared = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosia', bio: '', hasAvatar: true },
    });
    expect(await hydrateOwnLocalProfile(cleared.deps)).toBe(true);
    expect(cleared.applied).toContainEqual({
      kind: 'profile',
      name: 'Yosia',
      username: 'yosia',
      bio: '',
    });
  });

  it('never saves an @-prefixed display name (empty name falls back to the bare username)', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: '@yosia', handle: '@yosia', bio: '', hasAvatar: true },
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied[0]).toEqual({
      kind: 'profile',
      name: 'yosia',
      username: 'yosia',
      bio: '',
    });
  });

  it('resets a stale local avatar to bundled when the contract shares none', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosia', bio: '', hasAvatar: false },
      avatar: null,
      shouldResetAvatar: true,
      pinnedHandle: '@yosia',
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toContainEqual({
      kind: 'profile',
      name: 'Yosia',
      username: 'yosia',
      bio: '',
      avatar: BUNDLED,
    });

    // A just-edited local avatar is protected (shouldResetAvatar false).
    const protectedRun = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosia', bio: '', hasAvatar: false },
      avatar: null,
      shouldResetAvatar: false,
      pinnedHandle: '@yosia',
    });
    expect(await hydrateOwnLocalProfile(protectedRun.deps)).toBe(true);
    expect(protectedRun.applied).toEqual([
      { kind: 'profile', name: 'Yosia', username: 'yosia', bio: '' },
    ]);
  });

  it('does not reset the avatar when the contract avatar state is unknown', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@yosia', bio: '' },
      avatar: null,
      shouldResetAvatar: true,
      pinnedHandle: '@yosia',
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'profile', name: 'Yosia', username: 'yosia', bio: '' },
    ]);
  });

  it('does not roll back unpublished local edits (offline save / failed publish)', async () => {
    const { deps, applied, traces } = harness({
      authorId: 'SELF',
      display: { name: 'Old Account Name', handle: '@old_handle', bio: 'old bio', hasAvatar: true },
      avatar: 'data:image/png;base64,AAAA',
      pinnedHandle: '@old_handle',
      unpublishedLocalEdits: true,
    });
    // Hydration must skip entirely: local edits win until they are published.
    expect(await hydrateOwnLocalProfile(deps)).toBe(false);
    expect(applied).toEqual([]);
    expect(traces).toEqual(['freenet_profile_hydration_skipped_unpublished']);
  });

  it('does not overwrite an edit that lands while hydration is awaiting (race)', async () => {
    let dirty = false;
    const { deps, applied, traces } = harness({
      authorId: 'SELF',
      display: { name: 'Old Account', handle: '@old', bio: 'old bio', hasAvatar: true },
      avatar: 'data:image/png;base64,AAAA',
      pinnedHandle: '@old',
      unpublishedLocalEdits: () => dirty,
      onResolveDisplay: () => {
        // A local save happens while the account profile is being resolved.
        dirty = true;
      },
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(false);
    expect(applied).toEqual([]);
    expect(traces).toEqual(['freenet_profile_hydration_skipped_unpublished']);
  });

  it('normalizes the account username when syncing the pin', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: { name: 'Yosia', handle: '@New_Name', bio: '', hasAvatar: true },
      pinnedHandle: '@old',
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toContainEqual({ kind: 'handle', handle: '@new_name' });
    expect(applied[0]).toMatchObject({ kind: 'profile', username: 'new_name' });
  });

  it('keeps the local avatar when the local edit is newer than the account row (shared avatar branch)', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: {
        name: 'Yosia',
        handle: '@yosia',
        bio: '',
        hasAvatar: true,
        fetchedAt: 1_000,
      },
      avatar: 'data:image/png;base64,ACCOUNT',
      pinnedHandle: '@yosia',
      localAvatarEditedAt: 2_000,
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    // Avatar omitted from the update: the user's newer local photo survives.
    expect(applied).toEqual([
      { kind: 'profile', name: 'Yosia', username: 'yosia', bio: '' },
    ]);
  });

  it('applies the account avatar when the account row is newer than the local edit', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: {
        name: 'Yosia',
        handle: '@yosia',
        bio: '',
        hasAvatar: true,
        fetchedAt: 3_000,
      },
      avatar: 'data:image/png;base64,ACCOUNT',
      pinnedHandle: '@yosia',
      localAvatarEditedAt: 2_000,
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      {
        kind: 'profile',
        name: 'Yosia',
        username: 'yosia',
        bio: '',
        avatar: 'data:image/png;base64,ACCOUNT',
      },
    ]);
  });

  it('does not reset a local avatar to bundled when the null-avatar account row is older', async () => {
    const { deps, applied } = harness({
      authorId: 'SELF',
      display: {
        name: 'Yosia',
        handle: '@yosia',
        bio: '',
        hasAvatar: false,
        fetchedAt: 1_000,
      },
      pinnedHandle: '@yosia',
      shouldResetAvatar: true,
      localAvatarEditedAt: 2_000,
    });
    expect(await hydrateOwnLocalProfile(deps)).toBe(true);
    expect(applied).toEqual([
      { kind: 'profile', name: 'Yosia', username: 'yosia', bio: '' },
    ]);
  });
});

describe('accountAvatarSupersedesLocal (avatar reset/adopt boundary)', () => {
  it('keeps the local avatar for an older null-avatar account row', () => {
    expect(accountAvatarSupersedesLocal(1_000, 2_000)).toBe(false);
  });

  it('applies the account row when it is newer (reset to bundled allowed)', () => {
    expect(accountAvatarSupersedesLocal(3_000, 2_000)).toBe(true);
  });

  it('keeps the local avatar when the account row has no fetchedAt', () => {
    expect(accountAvatarSupersedesLocal(undefined, 2_000)).toBe(false);
  });

  it('keeps the local avatar when fetchedAt equals the local edit time (not strictly newer)', () => {
    expect(accountAvatarSupersedesLocal(2_000, 2_000)).toBe(false);
  });

  it('applies the account row when there was never a local avatar edit', () => {
    expect(accountAvatarSupersedesLocal(undefined, 0)).toBe(true);
  });
});
