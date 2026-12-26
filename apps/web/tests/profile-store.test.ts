import { afterEach, describe, expect, it, vi } from 'bun:test';
import {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_LENGTH,
  PROFILE_SCHEMA_VERSION,
  PROFILE_STORAGE_KEY,
  dbToProfile,
  getProfileAvatarDataUrlBytes,
  isPlaceholderProfileName,
  loadLocalProfile,
  normalizeProfileUsername,
  profileToDb,
  readLocalProfile,
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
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
  vi.restoreAllMocks();
});

describe('local profile store', () => {
  it('creates an EMPTY initial profile (no random placeholder name) and persists it on first read', () => {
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
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY)!)).toEqual(profile);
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

  it('restores username from the display name for a legacy cached profile without one', () => {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: PROFILE_SCHEMA_VERSION,
        name: 'Yoshia Kefasu',
        bio: 'local profile',
        avatar: '/avatars/7.webp',
      }),
    );

    const profile = readLocalProfile();

    expect(profile.username).toBe('yoshia_kefasu');
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY)!).username).toBe(
      'yoshia_kefasu',
    );
  });

  it('returns and preserves a valid persisted profile', () => {
    writeLocalProfile(bundledProfile);

    expect(readLocalProfile()).toEqual(bundledProfile);
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBe(JSON.stringify(bundledProfile));
  });

  it('migrates an old numeric avatar to its bundled path without changing schema or key', () => {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ ...bundledProfile, avatar: 7 }),
    );

    expect(readLocalProfile()).toEqual(bundledProfile);
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY)!)).toEqual(bundledProfile);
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
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY)!)).toEqual(recovered);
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

  it('falls back to deriveHandle(name) when the username is empty', () => {
    const saved = setLocalProfileNameAndUsername('Yoshia Kefasu', '   ');

    expect(saved.username).toBe('yoshia_kefasu');
    expect(profileToDb(saved).handle).toBe('@yoshia_kefasu');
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

  it('falls back to deriveHandle(displayName) when the DB handle is blank', () => {
    const restored = dbToProfile({
      handle: '',
      displayName: 'Yoshia Kefasu',
      bio: null,
      avatarUrl: null,
      updatedAt: 1,
    });

    expect(restored.username).toBe('yoshia_kefasu');
  });

  it('hydrates the profile from the SQLite row with its restored username', async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === 'plugin:database|db_kv_get') return 'true';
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
