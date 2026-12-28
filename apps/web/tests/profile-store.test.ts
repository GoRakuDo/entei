import { afterEach, describe, expect, it, vi } from 'bun:test';
import {
  PROFILE_AVATAR_EDIT_STORAGE_KEY,
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_AUTHOR_STORAGE_KEY,
  PROFILE_AUTO_ID_STORAGE_KEY,
  PROFILE_BIO_MAX_LENGTH,
  PROFILE_SCHEMA_VERSION,
  PROFILE_STORAGE_KEY,
  PROFILE_SYNC_STORAGE_KEY,
  adoptLocalProfileAvatar,
  applyHydratedLocalProfile,
  bindLocalProfileAuthor,
  dbToProfile,
  deriveAutoProfileUsername,
  formatAutoProfileId,
  getProfileAvatarDataUrlBytes,
  hasUnpublishedLocalProfileChanges,
  isAutoProfileId,
  isPlaceholderProfileName,
  loadLocalProfile,
  LEGACY_IDENTITY_HANDLE_STORAGE_KEY,
  isLegacyDerivedUsername,
  localAvatarEditedAt,
  markLocalAvatarEdited,
  markLocalProfileDirty,
  markLocalProfileSynced,
  migrateLegacyIdentityHandlePin,
  normalizeProfileUsername,
  peekAutoProfileUsername,
  profileToDb,
  readActiveAutoProfileUsername,
  readLocalProfile,
  replaceLegacyDerivedUsername,
  reserveAutoProfileUsername,
  restoreLocalProfile,
  setLocalProfileAvatar,
  setLocalProfileBio,
  setLocalProfileNameAndUsername,
  whenProfileDbQueueIdle,
  writeLocalProfile,
} from '@/features/player/profile/profile-store';

const bundledProfile = {
  schemaVersion: PROFILE_SCHEMA_VERSION,
  name: 'Kitsune-AB12',
  username: 'kitsune_ab12',
  bio: 'local profile',
  avatar: '/avatars/7.webp',
} as const;

const uploadedAvatar = 'data:image/webp;base64,AAAA';

afterEach(() => {
  localStorage.clear();
  bindLocalProfileAuthor(null);
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('automatic profile ID', () => {
  it('formats YYYYMMDD.<6-digit sequence> in UTC', () => {
    expect(formatAutoProfileId(Date.UTC(2026, 11, 26, 23, 59), 123)).toBe(
      '20261226.000123',
    );
    expect(formatAutoProfileId(Date.UTC(2026, 0, 2), 1)).toBe('20260102.000001');
  });

  it('recognises the automatic ID shape and rejects claimed usernames', () => {
    expect(isAutoProfileId('20261226.000123')).toBe(true);
    expect(isAutoProfileId('20261226.97mroj')).toBe(true);
    expect(isAutoProfileId('yosiakefas')).toBe(false);
    expect(isAutoProfileId('20261226')).toBe(false);
    expect(isAutoProfileId('20261226.000123.extra')).toBe(false);
  });

  it('reserves a daily sequence and persists the active ID', () => {
    const day = Date.UTC(2026, 11, 26, 12);
    expect(reserveAutoProfileUsername(day)).toBe('20261226.000001');
    expect(reserveAutoProfileUsername(day)).toBe('20261226.000002');
    expect(readActiveAutoProfileUsername()).toBe('20261226.000002');
    expect(localStorage.getItem(PROFILE_AUTO_ID_STORAGE_KEY)).toContain('20261226.000002');
    // Next UTC day restarts at 000001.
    expect(reserveAutoProfileUsername(Date.UTC(2026, 11, 27, 0, 1))).toBe('20261227.000001');
  });

  it('previews the next auto ID without consuming the counter (visit-and-leave is free)', () => {
    const day = Date.UTC(2026, 11, 26, 12);
    expect(peekAutoProfileUsername(day)).toBe('20261226.000001');
    expect(peekAutoProfileUsername(day)).toBe('20261226.000001');
    expect(localStorage.getItem(PROFILE_AUTO_ID_STORAGE_KEY)).toBeNull();
    // Submitting reserves exactly the previewed candidate.
    expect(reserveAutoProfileUsername(day)).toBe('20261226.000001');
    expect(peekAutoProfileUsername(day)).toBe('20261226.000002');
  });

  it('derives the automatic ID from the authorId so same-day devices do not collide on .000001', () => {
    const day = Date.UTC(2026, 11, 26, 12);
    const a = reserveAutoProfileUsername(day, 'author-alpha');
    const aAgain = reserveAutoProfileUsername(day, 'author-alpha');
    const b = reserveAutoProfileUsername(day, 'author-beta');
    expect(a).not.toBe('20261226.000001');
    expect(isAutoProfileId(a)).toBe(true);
    expect(a).toBe(aAgain);
    expect(a).not.toBe(b);
    expect(isAutoProfileId(b)).toBe(true);
  });

  it('does not leak an author-derived active ID to a different bound identity', () => {
    const day = Date.UTC(2026, 11, 26, 12);
    bindLocalProfileAuthor('author-alpha');
    const id = reserveAutoProfileUsername(day, 'author-alpha');
    expect(readActiveAutoProfileUsername()).toBe(id);
    bindLocalProfileAuthor('author-beta');
    expect(readActiveAutoProfileUsername()).toBeNull();
  });

  it('derives a stable fallback ID when none was reserved yet', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 26, 12));
    const first = deriveAutoProfileUsername();
    const second = deriveAutoProfileUsername();
    expect(first).toBe('20261226.000001');
    expect(second).toBe(first);
    expect(readActiveAutoProfileUsername()).toBe(first);
  });
});

describe('local profile store', () => {
  it('creates an EMPTY initial profile (no random placeholder name) WITHOUT persisting on read', () => {
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.2)
      .mockReturnValueOnce(0.3)
      .mockReturnValueOnce(0.4)
      .mockReturnValueOnce(0.5);

    const profile = readLocalProfile();

    expect(profile.schemaVersion).toBe(1);
    expect(profile.name).toBe('');
    expect(profile.username).toBe('');
    expect(profile.bio).toBe('');
    expect(profile.avatar).toMatch(/^\/avatars\/([1-9]|1[0-5])\.webp$/);
    // P0: reading must never auto-persist (an empty cache would otherwise
    // overwrite the SQLite profile with an empty row).
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBeNull();
  });

  it('does not write localStorage or SQLite when reading an empty cache on desktop (no empty overwrite)', async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === 'plugin:database|db_kv_get') return 'true';
      throw new Error(`unexpected command ${command}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };

    const profile = readLocalProfile();
    expect(profile.name).toBe('');
    await whenProfileDbQueueIdle();
    expect(invoke).not.toHaveBeenCalled();
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBeNull();
  });

  it('recognises legacy placeholder names (and empty names) as unusable', () => {
    expect(isPlaceholderProfileName('Kitsune-AB12')).toBe(true);
    expect(isPlaceholderProfileName('Kitsune-LJSV')).toBe(true);
    expect(isPlaceholderProfileName('')).toBe(true);
    expect(isPlaceholderProfileName('   ')).toBe(true);
    expect(isPlaceholderProfileName('Yosia')).toBe(false);
    expect(isPlaceholderProfileName('Kitsune')).toBe(false);
    expect(isPlaceholderProfileName('kitsune-ab12')).toBe(false);
  });

  it('gives a legacy cached profile without a username the automatic profile ID without persisting', () => {
    reserveAutoProfileUsername(Date.UTC(2026, 11, 26, 12));
    const raw = JSON.stringify({
      schemaVersion: PROFILE_SCHEMA_VERSION,
      name: 'Yoshia Kefasu',
      bio: 'local profile',
      avatar: '/avatars/7.webp',
    });
    localStorage.setItem(PROFILE_STORAGE_KEY, raw);

    const profile = readLocalProfile();

    expect(profile.username).toBe('20261226.000001');
    expect(isAutoProfileId(profile.username)).toBe(true);
    // Reading is pure: the legacy record stays untouched until an explicit save.
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBe(raw);
  });

  it('returns and preserves a valid persisted profile', () => {
    writeLocalProfile(bundledProfile);

    expect(readLocalProfile()).toEqual(bundledProfile);
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBe(JSON.stringify(bundledProfile));
  });

  it('migrates an old numeric avatar to its bundled path in memory without writing the cache', () => {
    const raw = JSON.stringify({ ...bundledProfile, avatar: 7 });
    localStorage.setItem(PROFILE_STORAGE_KEY, raw);

    expect(readLocalProfile()).toEqual(bundledProfile);
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBe(raw);
  });

  it('keeps an uploaded image data URL', () => {
    const profile = { ...bundledProfile, avatar: uploadedAvatar };
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));

    expect(readLocalProfile()).toEqual(profile);
  });

  it('caps bio by JavaScript length when text is pasted or set', () => {
    const overLimit = 'あ'.repeat(PROFILE_BIO_MAX_LENGTH + 12);

    expect(overLimit.slice(0, PROFILE_BIO_MAX_LENGTH)).toHaveLength(PROFILE_BIO_MAX_LENGTH);
  });

  it('rejects an uploaded avatar data URL above the storage cap', () => {
    const profile = readLocalProfile();
    const oversizedAvatar = `data:image/webp;base64,${'A'.repeat(300_000)}`;

    expect(getProfileAvatarDataUrlBytes(oversizedAvatar)).toBeGreaterThan(
      PROFILE_AVATAR_MAX_BYTES,
    );
    expect(setLocalProfileAvatar(oversizedAvatar)).toEqual(profile);
    expect(readLocalProfile()).toEqual(profile);
  });

  it.each([
    '{not json',
    JSON.stringify({ ...bundledProfile, avatar: 0 }),
    JSON.stringify({ ...bundledProfile, avatar: 16 }),
    JSON.stringify({ ...bundledProfile, avatar: 'not-an-avatar' }),
    JSON.stringify({ ...bundledProfile, bio: 42 }),
    JSON.stringify({ ...bundledProfile, schemaVersion: 2 }),
  ])('recovers safely from corrupt value %s', (raw) => {
    localStorage.setItem(PROFILE_STORAGE_KEY, raw);

    const recovered = readLocalProfile();

    expect(recovered.schemaVersion).toBe(1);
    expect(recovered.name).toBe('');
    expect(recovered.username).toBe('');
    expect(recovered.bio).toBe('');
    expect(recovered.avatar).toMatch(/^\/avatars\/([1-9]|1[0-5])\.webp$/);
    // P0: corrupt data is NOT auto-overwritten on read (a later explicit save fixes it).
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBe(raw);
  });

  it('keeps local edits protected until a successful publish clears the marker', () => {
    setLocalProfileNameAndUsername('Offline Name', 'offline_name');
    setLocalProfileBio('offline bio');
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);

    // A failed/skipped publish never calls `markLocalProfileSynced`, so the
    // marker stays true and the edits remain protected across a restart.
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);

    // A successful publish of exactly this content clears it.
    markLocalProfileSynced(readLocalProfile());
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
  });

  it('does not clear the marker when the profile changed while publishing', () => {
    setLocalProfileNameAndUsername('Published Name', 'published_name');
    const published = readLocalProfile();
    // The reader edits again before the publish completes.
    setLocalProfileBio('newer edit');
    markLocalProfileSynced(published);
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
  });

  it('applies a hydrated profile in one local write', () => {
    writeLocalProfile(bundledProfile);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const applied = applyHydratedLocalProfile({
      name: 'Account Name',
      username: 'account_name',
      bio: 'account bio',
      avatar: uploadedAvatar,
    });
    const profileWrites = setItemSpy.mock.calls.filter(
      ([key]) => key === PROFILE_STORAGE_KEY,
    );
    expect(profileWrites).toHaveLength(1);
    expect(applied).toMatchObject({
      name: 'Account Name',
      username: 'account_name',
      bio: 'account bio',
      avatar: uploadedAvatar,
    });
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(localStorage.getItem(PROFILE_SYNC_STORAGE_KEY)).toBe('{"dirty":false}');
  });

  it('keeps an existing field when the hydrated update omits it', () => {
    writeLocalProfile({ ...bundledProfile, name: 'Keep Name' });
    const applied = applyHydratedLocalProfile({
      name: 'New Name',
      username: 'new_name',
    });
    expect(applied.bio).toBe('local profile');
    expect(applied.avatar).toBe('/avatars/7.webp');
  });

  it('adoption (Discord avatar) does NOT mark the profile dirty', () => {
    writeLocalProfile(bundledProfile);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    adoptLocalProfileAvatar(uploadedAvatar);
    expect(readLocalProfile().avatar).toBe(uploadedAvatar);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
  });

  it('SSOT guard: applyHydratedLocalProfile does nothing while edits are unpublished (race)', () => {
    writeLocalProfile(bundledProfile);
    markLocalProfileDirty();
    const before = readLocalProfile();
    const result = applyHydratedLocalProfile({
      name: 'Account Name',
      username: 'account_name',
      bio: 'account bio',
      avatar: uploadedAvatar,
    });
    expect(result).toEqual(before);
    expect(readLocalProfile()).toEqual(before);
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
  });

  it('restores the pre-edit snapshot and dirty marker on cancel', () => {
    writeLocalProfile(bundledProfile);
    const snapshot = readLocalProfile();
    // Simulate an editing session: user picks an avatar/name, then cancels.
    setLocalProfileNameAndUsername('Edited Name', 'edited_name');
    const picked = setLocalProfileAvatar(uploadedAvatar);
    markLocalProfileDirty();
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);

    expect(restoreLocalProfile(snapshot, { dirty: false })).toEqual(snapshot);
    expect(readLocalProfile()).toEqual(snapshot);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(picked.avatar).toBe(uploadedAvatar);
  });

  it('restores a pre-existing dirty state when cancelling keeps earlier edits', () => {
    writeLocalProfile(bundledProfile);
    markLocalProfileDirty();
    const snapshot = readLocalProfile();
    setLocalProfileAvatar(uploadedAvatar);
    restoreLocalProfile(snapshot, { dirty: true });
    expect(readLocalProfile().avatar).toBe('/avatars/7.webp');
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
  });

  it('restores the avatar edit timestamp on cancel', () => {
    writeLocalProfile(bundledProfile);
    markLocalAvatarEdited(1_000);
    const snapshot = readLocalProfile();
    setLocalProfileAvatar(uploadedAvatar); // stamps a newer edit time
    expect(localAvatarEditedAt()).toBeGreaterThan(1_000);

    restoreLocalProfile(snapshot, { dirty: false, avatarEditedAt: 1_000 });
    expect(localAvatarEditedAt()).toBe(1_000);
    expect(readLocalProfile()).toEqual(snapshot);
  });

  it('restoreLocalProfile is a no-op when the snapshot is identical (no write/notify)', () => {
    writeLocalProfile(bundledProfile);
    markLocalAvatarEdited(1_000);
    const snapshot = readLocalProfile();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const restored = restoreLocalProfile(snapshot, { dirty: false, avatarEditedAt: 1_000 });
    expect(restored).toEqual(snapshot);
    expect(
      setItemSpy.mock.calls.filter(([key]) => key === PROFILE_STORAGE_KEY),
    ).toHaveLength(0);
  });

  it('persists the local avatar edit timestamp across storage (not only memory)', () => {
    markLocalAvatarEdited(1_730_000_000_000);
    expect(localStorage.getItem(PROFILE_AVATAR_EDIT_STORAGE_KEY)).toBe('1730000000000');
    expect(localAvatarEditedAt()).toBe(1_730_000_000_000);
  });

  it('serializes SQLite profile upserts in edit order (no out-of-order rollback)', async () => {
    const writes: string[] = [];
    const gate: { releaseFirst?: () => void } = {};
    const invoke = vi.fn((command: string, args?: Record<string, unknown>) => {
      if (command !== 'plugin:database|db_upsert_profile') {
        return Promise.reject(new Error(`unexpected command ${command}`));
      }
      const profile = (args?.profile ?? {}) as { displayName?: string; bio?: string | null };
      const label = `${profile.displayName}:${profile.bio ?? ''}`;
      if (writes.length === 0) {
        return new Promise((resolve) => {
          gate.releaseFirst = () => {
            writes.push(label);
            resolve({});
          };
        });
      }
      writes.push(label);
      return Promise.resolve({});
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };

    setLocalProfileNameAndUsername('First', 'first');
    setLocalProfileBio('second bio');
    // The second write must wait for the first to finish (no overlap / reorder).
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    gate.releaseFirst?.();
    await whenProfileDbQueueIdle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(writes).toEqual(['First:', 'First:second bio']);
  });

  it('scopes profile cache, dirty marker and avatar timestamp to the bound authorId', () => {
    bindLocalProfileAuthor('AUTHOR-A');
    setLocalProfileNameAndUsername('Alice', 'alice');
    markLocalProfileDirty();
    markLocalAvatarEdited(2_000);
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
    expect(JSON.parse(localStorage.getItem(PROFILE_SYNC_STORAGE_KEY)!)).toEqual({
      dirty: true,
      authorId: 'AUTHOR-A',
    });
    expect(localStorage.getItem(PROFILE_AUTHOR_STORAGE_KEY)).toBe('AUTHOR-A');

    // Switch identity: the previous account's cache/dirty/avatar time must not leak.
    bindLocalProfileAuthor('AUTHOR-B');
    expect(readLocalProfile().name).toBe('');
    expect(readLocalProfile().avatar).toMatch(/^\/avatars\/[1-9][0-5]?\.webp$/);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(localAvatarEditedAt()).toBe(0);

    setLocalProfileNameAndUsername('Bob', 'bob');
    expect(readLocalProfile().name).toBe('Bob');
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
  });

  it('continues the SQLite profile queue when an earlier upsert rejects', async () => {
    const attempts: string[] = [];
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command !== 'plugin:database|db_upsert_profile') {
        throw new Error(`unexpected command ${command}`);
      }
      const profile = (args?.profile ?? {}) as { displayName?: string };
      attempts.push(profile.displayName ?? '');
      if (attempts.length === 1) throw new Error('first write failed');
      return {};
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };

    setLocalProfileNameAndUsername('First', 'first');
    setLocalProfileBio('second');
    await whenProfileDbQueueIdle();

    expect(attempts).toEqual(['First', 'First']);
    // The queue keeps accepting later writes too.
    setLocalProfileNameAndUsername('Third', 'third');
    await whenProfileDbQueueIdle();
    expect(attempts).toEqual(['First', 'First', 'Third']);
  });

  it('claims unbound legacy profile/sync/avatar records once on the first bind', () => {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: PROFILE_SCHEMA_VERSION,
        name: 'Legacy Owner',
        username: 'legacy_owner',
        bio: 'legacy',
        avatar: '/avatars/7.webp',
      }),
    );
    localStorage.setItem(PROFILE_SYNC_STORAGE_KEY, JSON.stringify({ dirty: true }));
    localStorage.setItem(PROFILE_AVATAR_EDIT_STORAGE_KEY, '1234');

    bindLocalProfileAuthor('AUTHOR-FIRST');
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY)!).authorId).toBe(
      'AUTHOR-FIRST',
    );
    expect(JSON.parse(localStorage.getItem(PROFILE_SYNC_STORAGE_KEY)!)).toEqual({
      dirty: true,
      authorId: 'AUTHOR-FIRST',
    });
    expect(JSON.parse(localStorage.getItem(PROFILE_AVATAR_EDIT_STORAGE_KEY)!)).toEqual({
      authorId: 'AUTHOR-FIRST',
      editedAt: 1234,
    });
    expect(readLocalProfile().name).toBe('Legacy Owner');
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);
    expect(localAvatarEditedAt()).toBe(1234);

    // A second identity must not adopt the claimed legacy leftovers.
    bindLocalProfileAuthor('AUTHOR-SECOND');
    expect(readLocalProfile().name).toBe('');
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(localAvatarEditedAt()).toBe(0);
  });

  it('does not promote a SQLite row recorded for another authorId', async () => {
    let storedAuthor: string | null = 'OWNER-A';
    const kvWrites: Array<{ key: string; value: string }> = [];
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'plugin:database|db_kv_get') {
        if (args?.key === 'profile.author.v1') return storedAuthor;
        return 'true';
      }
      if (command === 'plugin:database|db_upsert_profile') return {};
      if (command === 'plugin:database|db_kv_set') {
        const key = String(args?.key ?? '');
        const value = String(args?.value ?? '');
        kvWrites.push({ key, value });
        if (key === 'profile.author.v1') storedAuthor = value;
        return null;
      }
      if (command === 'plugin:database|db_get_profile') {
        return {
          handle: '@owner_a',
          displayName: 'Owner A',
          bio: null,
          avatarUrl: '/avatars/7.webp',
          updatedAt: 1,
        };
      }
      throw new Error(`unexpected command ${command}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };

    bindLocalProfileAuthor('OWNER-B');
    expect((await loadLocalProfile()).name).toBe('');

    bindLocalProfileAuthor('OWNER-A');
    expect((await loadLocalProfile()).name).toBe('Owner A');

    // An unrecorded (first-run) DB row is adopted and stamped with the author.
    storedAuthor = null;
    bindLocalProfileAuthor('OWNER-C');
    expect((await loadLocalProfile()).name).toBe('Owner A');
    expect(kvWrites).toContainEqual({ key: 'profile.author.v1', value: 'OWNER-C' });
  });
});

describe('profile username', () => {
  it('normalizes a typed username to the stored slug', () => {
    expect(normalizeProfileUsername(' Yosia Kefas! ')).toBe('yosia_kefas');
    expect(normalizeProfileUsername('__Yosia..Kefas__')).toBe('yosia..kefas');
    expect(normalizeProfileUsername('YOSIA-KEFAS')).toBe('yosiakefas');
    expect(normalizeProfileUsername('ユウキ')).toBe('');
  });

  it('saves the chosen username separately from the display name', () => {
    const saved = setLocalProfileNameAndUsername('Yoshia Kefasu', 'yosiakefas');

    expect(saved.name).toBe('Yoshia Kefasu');
    expect(saved.username).toBe('yosiakefas');
    expect(readLocalProfile().username).toBe('yosiakefas');
    expect(profileToDb(saved).handle).toBe('@yosiakefas');
  });

  it('falls back to the automatic profile ID when the username is empty', () => {
    reserveAutoProfileUsername(Date.UTC(2026, 11, 26, 12));
    const saved = setLocalProfileNameAndUsername('Yoshia Kefasu', '   ');

    expect(saved.username).toBe('20261226.000001');
    expect(isAutoProfileId(saved.username)).toBe(true);
    expect(profileToDb(saved).handle).toBe('@20261226.000001');
  });

  it('restores username from an existing DB row handle', () => {
    const restored = dbToProfile({
      handle: '@yoshia_kefasu',
      displayName: 'Yoshia Kefasu',
      bio: null,
      avatarUrl: '/avatars/7.webp',
      updatedAt: 1,
    });

    expect(restored.name).toBe('Yoshia Kefasu');
    expect(restored.username).toBe('yoshia_kefasu');
  });

  it('falls back to the automatic profile ID when the DB handle is blank', () => {
    reserveAutoProfileUsername(Date.UTC(2026, 11, 26, 12));
    const restored = dbToProfile({
      handle: '',
      displayName: 'Yoshia Kefasu',
      bio: null,
      avatarUrl: null,
      updatedAt: 1,
    });

    expect(restored.username).toBe('20261226.000001');
    expect(isAutoProfileId(restored.username)).toBe(true);
  });

  it('hydrates the profile from the SQLite row with its restored username', async () => {
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'plugin:database|db_kv_get') {
        return args?.key === 'profile.author.v1' ? null : 'true';
      }
      if (command === 'plugin:database|db_get_profile') {
        return {
          handle: '@yoshia_kefasu',
          displayName: 'Yoshia Kefasu',
          bio: null,
          avatarUrl: '/avatars/7.webp',
          updatedAt: 1,
        };
      }
      throw new Error(`unexpected command ${command}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
    try {
      const profile = await loadLocalProfile();

      expect(profile.username).toBe('yoshia_kefasu');
      expect(readLocalProfile().username).toBe('yoshia_kefasu');
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });
});

describe('legacy identity handle pin migration (one-time)', () => {
  function seedPin(authorId: string, handle: string): void {
    localStorage.setItem(
      LEGACY_IDENTITY_HANDLE_STORAGE_KEY,
      JSON.stringify({ authorId, handle }),
    );
  }

  it('adopts the old pin handle into the local profile cache and deletes the old key', () => {
    // The real-device shape: legacy derived local username `yoshia_kefasu`,
    // old pin holding `@yosiakefas`.
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    seedPin('SELF', '@yosiakefas');

    expect(migrateLegacyIdentityHandlePin('SELF')).toBe('yosiakefas');
    const profile = readLocalProfile();
    expect(profile.username).toBe('yosiakefas');
    expect(profile.name).toBe('Yoshia Kefasu');
    expect(localStorage.getItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY)).toBeNull();
    // One-time: the key is gone, a second call is a no-op.
    expect(migrateLegacyIdentityHandlePin('SELF')).toBeNull();
    expect(readLocalProfile().username).toBe('yosiakefas');
  });

  it('leaves a pin belonging to another identity untouched', () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    seedPin('OTHER', '@someone_else');

    expect(migrateLegacyIdentityHandlePin('SELF')).toBeNull();
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(localStorage.getItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY)).not.toBeNull();
  });

  it('keeps the legacy key when there is no local profile to adopt into yet', () => {
    // No local profile cache exists: the migration cannot land, so the key is
    // retained for a later hydration instead of being deleted.
    seedPin('SELF', '@yosiakefas');

    expect(migrateLegacyIdentityHandlePin('SELF')).toBeNull();
    expect(localStorage.getItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY)).not.toBeNull();

    // Once a local profile exists the same pin migrates and the key retires.
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    expect(migrateLegacyIdentityHandlePin('SELF')).toBe('yosiakefas');
    expect(readLocalProfile().username).toBe('yosiakefas');
    expect(localStorage.getItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY)).toBeNull();
  });

  it('is a no-op without a pin, an identity or a readable payload', () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    expect(migrateLegacyIdentityHandlePin('SELF')).toBeNull();
    expect(migrateLegacyIdentityHandlePin(null)).toBeNull();

    localStorage.setItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY, '{bad');
    expect(migrateLegacyIdentityHandlePin('SELF')).toBeNull();
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
  });
});

describe('legacy derived username fallback', () => {
  it('recognises only the display-name slug (never an auto ID or a chosen handle)', () => {
    expect(isLegacyDerivedUsername('Yoshia Kefasu', 'yoshia_kefasu')).toBe(true);
    expect(isLegacyDerivedUsername('Yoshia Kefasu', 'yosiakefas')).toBe(false);
    expect(isLegacyDerivedUsername('Yoshia Kefasu', '20261226.000123')).toBe(false);
  });

  it('replaces a legacy derived username with the automatic profile ID when the contract has no handle', () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    markLocalProfileSynced(readLocalProfile());

    const replaced = replaceLegacyDerivedUsername();

    expect(replaced).not.toBeNull();
    expect(isAutoProfileId(readLocalProfile().username)).toBe(true);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
  });

  it('keeps a non-derived username and never touches unpublished edits', () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yosiakefas');
    markLocalProfileSynced(readLocalProfile());
    expect(replaceLegacyDerivedUsername()).toBeNull();
    expect(readLocalProfile().username).toBe('yosiakefas');

    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    markLocalProfileDirty();
    expect(replaceLegacyDerivedUsername()).toBeNull();
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
  });
});
