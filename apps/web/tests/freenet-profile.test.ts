/**
 * Tests for the Freenet profile layer (docs §10.5).
 * ---------------------------------------------------------------------------
 * No Rust process and no node is started: the pure rules are called directly and
 * the WS client is driven through a scripted connection. What matters here:
 * - a wire profile that the contract would reject is dropped (fail-closed),
 * - an author whose profile is not fetched keeps the signed `handle`,
 * - the cache is invalidated by age and never downgraded by an older version,
 * - the publish flow signs in Rust and sends from the web layer, skipping
 *   silently (trace only) when there is no identity or it is locked,
 * - the avatar is dropped from the public payload when it exceeds 64 KiB,
 *   instead of blocking the whole update.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  FREENET_PROFILE_CACHE_TTL_MS,
  FREENET_PROFILE_MAX_AVATAR_BYTES,
  FreenetProfileClient,
  chooseNewerProfile,
  isCachedProfileStale,
  parseFreenetProfile,
  parseFreenetProfileState,
  normalizeProfileDisplay,
  postDisplay,
  profileDisplayFrom,
  resolveAuthor,
  resolvePublishHandle,
  canAutoPublishIntoEmptyContract,
  isPlaceholderHandle,
  isPlaceholderName,
  publicAvatarPayload,
  publishOwnProfile,
  resolveFeedProfiles,
  shouldFetchProfile,
  type CachedFreenetProfile,
  type FreenetProfile,
  type FreenetProfileConnection,
  type PublishOwnProfileDeps,
} from '@/features/timeline/freenet-profile';

const AUTHOR = '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';
/** A valid base58 contract instance id (43–44 chars of the Bitcoin alphabet). */
const INSTANCE = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
const OTHER_AUTHOR = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';

/** A correctly shaped wire profile (values are arbitrary but in-bounds). */
function profile(overrides: Partial<FreenetProfile> = {}): FreenetProfile {
  return {
    version: 3,
    handle: '@yosia',
    display_name: 'Yosia',
    bio: 'learning Japanese',
    avatar: null,
    avatar_mime: '',
    updated_at: 1_730_000_000_000,
    history: [],
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...overrides,
  };
}

function encode(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                  */
/* ------------------------------------------------------------------------ */

describe('parseFreenetProfile', () => {
  it('accepts a well-formed profile and a null avatar', () => {
    const parsed = parseFreenetProfile(profile());
    expect(parsed).not.toBeNull();
    expect(parsed?.display_name).toBe('Yosia');
    expect(parsed?.avatar).toBeNull();
  });

  it('drops a record with a missing, empty or non-canonical field', () => {
    expect(parseFreenetProfile(null)).toBeNull();
    expect(parseFreenetProfile('nope')).toBeNull();
    expect(parseFreenetProfile(profile({ handle: '' }))).toBeNull();
    expect(parseFreenetProfile(profile({ version: 0 }))).toBeNull();
    expect(parseFreenetProfile(profile({ version: 1.5 }))).toBeNull();
    expect(parseFreenetProfile(profile({ sig: 'zz' }))).toBeNull();
    expect(parseFreenetProfile(profile({ sig: 'B'.repeat(140) }))).toBeNull();
    expect(parseFreenetProfile(profile({ pubkey: '' }))).toBeNull();
    // Over the contract caps.
    expect(parseFreenetProfile(profile({ handle: `@${'h'.repeat(64)}` }))).toBeNull();
    expect(parseFreenetProfile(profile({ bio: 'b'.repeat(361) }))).toBeNull();
    expect(
      parseFreenetProfile(profile({ display_name: 'n'.repeat(65) })),
    ).toBeNull();
  });

  it('accepts a legacy profile without updated_at (contract serde default 0)', () => {
    const legacy = { ...profile() } as Record<string, unknown>;
    delete legacy.updated_at;
    delete legacy.history;
    const parsed = parseFreenetProfile(legacy);
    expect(parsed).not.toBeNull();
    expect(parsed?.updated_at).toBe(0);
    expect(parsed?.history).toEqual([]);
  });

  it('reads contract state bytes, treating empty bytes and null as "not published"', () => {
    expect(parseFreenetProfileState(encode(profile()))?.version).toBe(3);
    expect(parseFreenetProfileState([])).toBeNull();
    expect(parseFreenetProfileState(encode(null))).toBeNull();
    expect(parseFreenetProfileState(encode([profile()]))).toBeNull();
    expect(parseFreenetProfileState(Array.from(new TextEncoder().encode('{')))).toBeNull();
  });

  it('rejects the strict avatar/MIME contradictions the contract refuses (fail-closed)', () => {
    // `Some("")` is NOT "no avatar" — an empty string is invalid.
    expect(parseFreenetProfile(profile({ avatar: '', avatar_mime: 'image/webp' }))).toBeNull();
    expect(parseFreenetProfile(profile({ avatar: '' }))).toBeNull();
    // `null` avatar requires an EMPTY mime.
    expect(parseFreenetProfile(profile({ avatar: null, avatar_mime: 'image/webp' }))).toBeNull();
    // Missing avatar field is invalid (contract Option is required).
    const missingAvatar = { ...profile() } as Record<string, unknown>;
    delete missingAvatar.avatar;
    expect(parseFreenetProfile(missingAvatar)).toBeNull();
    // Non-allowlisted or wrong-case MIME is rejected.
    expect(
      parseFreenetProfile(profile({ avatar: 'aGVsbG8=', avatar_mime: 'image/svg+xml' })),
    ).toBeNull();
    expect(
      parseFreenetProfile(profile({ avatar: 'aGVsbG8=', avatar_mime: 'image/WebP' })),
    ).toBeNull();
    expect(
      parseFreenetProfile(profile({ avatar: 'aGVsbG8=', avatar_mime: 'image/webp' }))?.avatar,
    ).toBe('aGVsbG8=');
    // Non-canonical base64 (non-zero spare bits) is rejected.
    expect(
      parseFreenetProfile(profile({ avatar: 'aGVsbG9=', avatar_mime: 'image/webp' })),
    ).toBeNull();
    // Over the 64 KiB decoded cap is rejected.
    const tooBig = 'A'.repeat(87384 + 4);
    expect(
      parseFreenetProfile(profile({ avatar: tooBig, avatar_mime: 'image/webp' })),
    ).toBeNull();
    // An invalid record decodes as null (never cached as a good profile).
    expect(
      parseFreenetProfileState(encode(profile({ avatar: '', avatar_mime: 'image/webp' }))),
    ).toBeNull();
    // Non-integer / negative updated_at is rejected (contract u64).
    expect(parseFreenetProfile(profile({ updated_at: -1 }))).toBeNull();
    expect(parseFreenetProfile(profile({ updated_at: 1.5 }))).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Display fallback                                                         */
/* ------------------------------------------------------------------------ */

describe('postDisplay', () => {
  const post = {
    authorId: OTHER_AUTHOR,
    authorName: '@peer',
    authorHandle: '@peer',
  };

  it('falls back to the signed handle when the profile is unknown (never duplicating the @)', () => {
    // The ACCOUNT profile (Freenet) is the only display-name source; otherwise
    // the immutable signed handle is shown — never a local/legacy name. The
    // fallback NAME drops the leading `@` because the card already renders the
    // `@handle` on its own line right below.
    expect(postDisplay(post, new Map())).toEqual({
      name: 'peer',
      handle: '@peer',
    });
    // A real signed display name stays as the name.
    expect(
      postDisplay({ authorName: 'Local', authorHandle: '@local' }, new Map()),
    ).toEqual({ name: 'Local', handle: '@local' });
  });

  it('uses the fetched Freenet profile when there is one', () => {
    const profiles = new Map([
      [OTHER_AUTHOR, { name: 'Peer Name', handle: '@peer' }],
    ]);
    expect(postDisplay(post, profiles)).toEqual({
      name: 'Peer Name',
      handle: '@peer',
    });
  });

  it('never applies another author profile', () => {
    const profiles = new Map([[AUTHOR, { name: 'Someone Else', handle: '@x' }]]);
    expect(postDisplay(post, profiles).name).toBe('peer');
  });

  it('shows the account (Freenet) profile for our own post signed with an old handle', () => {
    // The signed handle is immutable; the display resolves the author's
    // account profile, not a local device cache.
    const mine = {
      authorId: AUTHOR,
      authorName: '@old_handle',
      authorHandle: '@old_handle',
    };
    const profiles = new Map([[AUTHOR, { name: 'Yosia', handle: '@new_handle' }]]);
    expect(postDisplay(mine, profiles)).toEqual({
      name: 'Yosia',
      handle: '@new_handle',
    });
  });

  it('keeps the known account handle when the display name is a placeholder', () => {
    // The post was signed with an old handle, but the profile map knows the
    // account's current handle: use it rather than the stale signed handle.
    const mine = {
      authorId: AUTHOR,
      authorName: '@old_signed',
      authorHandle: '@old_signed',
    };
    expect(
      postDisplay(
        mine,
        new Map([[AUTHOR, { name: 'Kitsune-LJSV', handle: '@current_handle' }]]),
      ),
    ).toEqual({ name: 'current_handle', handle: '@current_handle' });
  });

  it('never renders a legacy placeholder display name as the author', () => {
    const mine = {
      authorId: AUTHOR,
      authorName: 'Kitsune-LJSV',
      authorHandle: '@yosiakefas',
    };
    // No resolved profile → signed handle, not the legacy local name, and the
    // name line carries no `@` (the handle line below already has it).
    expect(postDisplay(mine, new Map())).toEqual({
      name: 'yosiakefas',
      handle: '@yosiakefas',
    });
    // A cached profile that itself carries a placeholder name is ignored too.
    expect(
      postDisplay(
        mine,
        new Map([[AUTHOR, { name: 'Kitsune-LJSV', handle: '@yosiakefas' }]]),
      ),
    ).toEqual({ name: 'yosiakefas', handle: '@yosiakefas' });
  });

  it('keeps a real signed authorName as the fallback name (own post without a profile)', () => {
    const mine = {
      authorId: AUTHOR,
      authorName: 'Yoshia Kefasu',
      authorHandle: '@yosiakefas',
    };
    expect(postDisplay(mine, new Map())).toEqual({
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
    });
  });

  it('shows the same account profile for the same authorId on another device', () => {
    // Device B has no local profile for this post (its local profile is empty /
    // legacy random), yet the author display is the account profile or the
    // signed handle — Kitsune never appears.
    const fromDeviceA = {
      authorId: AUTHOR,
      authorName: '@yosiakefas',
      authorHandle: '@yosiakefas',
    };
    expect(
      postDisplay(
        fromDeviceA,
        new Map([[AUTHOR, { name: 'Yosia', handle: '@yosiakefas' }]]),
      ),
    ).toEqual({ name: 'Yosia', handle: '@yosiakefas' });
    expect(postDisplay(fromDeviceA, new Map())).toEqual({
      name: 'yosiakefas',
      handle: '@yosiakefas',
    });
  });
});

describe('resolveAuthor / normalizeProfileDisplay (single author resolution)', () => {
  it('looks a profile up by authorId and normalizes name + handle', () => {
    const profiles = new Map([
      [AUTHOR, { name: '@Yosia', handle: 'yosiakefas' }],
    ]);
    expect(resolveAuthor(AUTHOR, profiles)).toEqual({
      name: 'Yosia',
      handle: '@yosiakefas',
    });
    expect(resolveAuthor('someone-else', profiles)).toBeNull();
    expect(resolveAuthor(undefined, profiles)).toBeNull();
  });

  it('never lets a leading @ or a placeholder land in the display name', () => {
    expect(normalizeProfileDisplay('@Yosia', '@yosiakefas')).toEqual({
      name: 'Yosia',
      handle: '@yosiakefas',
    });
    expect(normalizeProfileDisplay('Kitsune-LJSV', '@yosiakefas')).toEqual({
      name: 'yosiakefas',
      handle: '@yosiakefas',
    });
    expect(normalizeProfileDisplay('', 'yosiakefas')).toEqual({
      name: 'yosiakefas',
      handle: '@yosiakefas',
    });
  });

  it('resolves the profile screen and a post card through the same lookup', () => {
    // The profile screen renders `postDisplay` of the own row with the same
    // profiles map the feed uses: both must show the identical name + handle.
    const profiles = new Map([
      [AUTHOR, { name: '@Yoshia Kefasu', handle: 'yosiakefas' }],
    ]);
    const card = postDisplay(
      { authorId: AUTHOR, authorName: '@yosiakefas', authorHandle: '@yosiakefas' },
      profiles,
    );
    const profileScreen = postDisplay(
      { authorId: AUTHOR, authorName: 'Yoshia Kefasu', authorHandle: '@yoshia_kefasu' },
      profiles,
    );
    expect(card).toEqual({ name: 'Yoshia Kefasu', handle: '@yosiakefas' });
    expect(profileScreen).toEqual(card);
  });
});

describe('profileDisplayFrom', () => {
  it('adds the @ to a handle and falls back to the bare username when the name is empty', () => {
    expect(profileDisplayFrom(profile({ handle: 'yosia' }))).toEqual({
      name: 'Yosia',
      handle: '@yosia',
    });
    // Empty display_name → username WITHOUT `@`: an `@`-prefixed name would be
    // saved by hydration as a display name starting with `@`.
    expect(profileDisplayFrom(profile({ handle: '@yosia', display_name: '  ' }))).toEqual({
      name: 'yosia',
      handle: '@yosia',
    });
  });
});

/* ------------------------------------------------------------------------ */
/* Cache invalidation                                                       */
/* ------------------------------------------------------------------------ */

describe('profile cache', () => {
  const now = 1_730_000_000_000;
  const row = (fetchedAt: number): Pick<CachedFreenetProfile, 'fetchedAt'> => ({
    fetchedAt,
  });

  it('treats a fresh row as usable and an old one as stale', () => {
    expect(isCachedProfileStale(row(now - 1_000), now)).toBe(false);
    expect(isCachedProfileStale(row(now - FREENET_PROFILE_CACHE_TTL_MS - 1), now)).toBe(true);
    // Exactly at the TTL is still fresh (inclusive bound).
    expect(isCachedProfileStale(row(now - FREENET_PROFILE_CACHE_TTL_MS), now)).toBe(false);
    // A row stamped in the future (a clock that went backwards) is stale rather
    // than pinned forever.
    expect(isCachedProfileStale(row(now + 60_000), now)).toBe(true);
  });

  it('fetches only for a missing or stale author', () => {
    expect(shouldFetchProfile(null, now)).toBe(true);
    expect(shouldFetchProfile(undefined, now)).toBe(true);
    expect(shouldFetchProfile(row(now - 1_000), now)).toBe(false);
    expect(shouldFetchProfile(row(now - FREENET_PROFILE_CACHE_TTL_MS - 1), now)).toBe(true);
  });

  it('keeps the cached row when the fetched version is not newer', () => {
    const cached: CachedFreenetProfile = {
      authorId: AUTHOR,
      version: 5,
      handle: '@yosia',
      displayName: 'Yosia',
      fetchedAt: now - 1,
    };
    // Older versions change nothing (the contract refuses them). An EQUAL
    // version with the same content also changes nothing.
    expect(chooseNewerProfile(cached, profile({ version: 4 }), AUTHOR, now)).toBeNull();
    expect(chooseNewerProfile(cached, profile({ version: 5 }), AUTHOR, now)).toBeNull();
  });

  it('heals a same-version conflict when the content differs (concurrent save loser)', () => {
    // Two devices saved version 3; the contract kept the other one. The loser's
    // cache holds its rejected value at the same version, so ignoring every
    // equal version would keep showing/publishing it forever.
    const cached: CachedFreenetProfile = {
      authorId: AUTHOR,
      version: 3,
      handle: '@loser',
      displayName: 'Loser Name',
      bio: 'loser bio',
      avatarMime: '',
      fetchedAt: now - 1,
    };
    const next = chooseNewerProfile(
      cached,
      profile({
        version: 3,
        handle: '@winner',
        display_name: 'Winner Name',
        bio: 'winner bio',
      }),
      AUTHOR,
      now,
    );
    expect(next).toEqual({
      authorId: AUTHOR,
      version: 3,
      handle: '@winner',
      displayName: 'Winner Name',
      bio: 'winner bio',
      avatarMime: '',
      fetchedAt: now,
    });

    // A bio-only difference at the same version is a conflict too.
    const sameDisplay: CachedFreenetProfile = {
      authorId: AUTHOR,
      version: 3,
      handle: '@yosia',
      displayName: 'Yosia',
      bio: 'old bio',
      fetchedAt: now - 1,
    };
    expect(
      chooseNewerProfile(sameDisplay, profile({ version: 3, bio: 'new bio' }), AUTHOR, now),
    ).not.toBeNull();
  });

  it('writes a newer version with the display name the feed will use', () => {
    const cached: CachedFreenetProfile = {
      authorId: AUTHOR,
      version: 1,
      handle: '@old',
      displayName: 'Old',
      fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
    };
    const next = chooseNewerProfile(
      cached,
      profile({ version: 2, handle: '@new', display_name: 'New' }),
      AUTHOR,
      now,
    );
    expect(next).toEqual({
      authorId: AUTHOR,
      version: 2,
      handle: '@new',
      displayName: 'New',
      bio: 'learning Japanese',
      avatarMime: '',
      fetchedAt: now,
    });
    // Nothing cached yet: the first fetch is always stored.
    expect(chooseNewerProfile(null, profile({ version: 1 }), AUTHOR, now)?.version).toBe(1);
  });
});

/* ------------------------------------------------------------------------ */
/* Avatar payload                                                           */
/* ------------------------------------------------------------------------ */

describe('publicAvatarPayload', () => {
  /** Base64 of `bytes` zero bytes (standard alphabet, padded). */
  const base64Of = (bytes: number): string => {
    const raw = new Uint8Array(bytes);
    let binary = '';
    for (const byte of raw) binary += String.fromCharCode(byte);
    return btoa(binary);
  };

  it('shares a data URL that fits in 64 KiB', () => {
    const base64 = base64Of(1_024);
    expect(publicAvatarPayload(`data:image/webp;base64,${base64}`)).toEqual({
      base64,
      mime: 'image/webp',
    });
  });

  it('shares exactly 64 KiB and refuses one byte more', () => {
    const atCap = base64Of(FREENET_PROFILE_MAX_AVATAR_BYTES);
    expect(publicAvatarPayload(`data:image/webp;base64,${atCap}`).base64).toBe(atCap);
    const over = base64Of(FREENET_PROFILE_MAX_AVATAR_BYTES + 1);
    // The rest of the profile still publishes; only the avatar is dropped.
    expect(publicAvatarPayload(`data:image/webp;base64,${over}`)).toEqual({
      base64: null,
      mime: '',
    });
  });

  it('does not share a bundled avatar path or a non-base64 data URL', () => {
    expect(publicAvatarPayload('/avatars/3.webp')).toEqual({ base64: null, mime: '' });
    expect(publicAvatarPayload('data:image/svg+xml,<svg/>')).toEqual({
      base64: null,
      mime: '',
    });
    expect(publicAvatarPayload('')).toEqual({ base64: null, mime: '' });
  });

  it('fails safe (drops only the avatar) for a MIME outside the contract allowlist', () => {
    // image/gif parses as a data URL but the contract allowlist refuses it:
    // keeping it would make the WHOLE profile fail to sign/validate.
    expect(publicAvatarPayload('data:image/gif;base64,aGVsbG8=')).toEqual({
      base64: null,
      mime: '',
    });
    // Wrong casing is outside the allowlist too (contract is exact-match).
    expect(publicAvatarPayload('data:image/PNG;base64,aGVsbG8=')).toEqual({
      base64: null,
      mime: '',
    });
  });
});

/* ------------------------------------------------------------------------ */
/* Feed resolution (cache + GET)                                            */
/* ------------------------------------------------------------------------ */

describe('resolveFeedProfiles', () => {
  const now = 1_730_000_000_000;

  function harness(options: {
    rows?: CachedFreenetProfile[];
    fetched?: FreenetProfile | null;
    instanceId?: string | null;
  } = {}) {
    const stored: CachedFreenetProfile[] = [];
    const getCalls: string[] = [];
    const rows = options.rows ?? [];
    const deps = {
      readCache: async (authorIds: readonly string[]) =>
        rows.filter((row) => authorIds.includes(row.authorId)),
      contractIdFor: async () => (options.instanceId === undefined ? INSTANCE : options.instanceId),
      getProfile: async (instanceId: string) => {
        getCalls.push(instanceId);
        return options.fetched === undefined ? profile() : options.fetched;
      },
      storeProfile: (row: CachedFreenetProfile) => {
        stored.push(row);
      },
      now: () => now,
    };
    return { deps, stored, getCalls };
  }

  it('shows a cached row without asking the node', async () => {
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 4,
          handle: '@cached',
          displayName: 'Cached Name',
          fetchedAt: now - 1_000,
        },
      ],
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'Cached Name', handle: '@cached' });
    expect(h.getCalls).toHaveLength(0);
  });

  it('normalizes a cached placeholder row on read (never shows Kitsune-LJSV)', async () => {
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 4,
          handle: '@kitsune_ljsv',
          displayName: 'Kitsune-LJSV',
          fetchedAt: now - 1_000,
        },
        {
          authorId: OTHER_AUTHOR,
          version: 4,
          handle: '@yosiakefas',
          displayName: 'Kitsune-LJSV',
          fetchedAt: now - 1_000,
        },
      ],
    });
    const resolved = await resolveFeedProfiles([AUTHOR, OTHER_AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: '', handle: '' });
    expect(resolved.get(OTHER_AUTHOR)).toEqual({ name: 'yosiakefas', handle: '@yosiakefas' });
  });

  it('GETs when the cache is empty or stale (own profile hydrate path)', async () => {
    // Both cases must hit the node: no cached row, and a row past the TTL.
    const empty = harness({ fetched: profile({ version: 1 }) });
    expect((await resolveFeedProfiles([AUTHOR], empty.deps)).get(AUTHOR)?.handle).toBe('@yosia');
    expect(empty.getCalls).toEqual([INSTANCE]);

    const stale = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 1,
          handle: '@old',
          displayName: 'Old',
          fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
        },
      ],
      fetched: profile({ version: 2, handle: '@new', display_name: 'New' }),
    });
    expect((await resolveFeedProfiles([AUTHOR], stale.deps)).get(AUTHOR)?.handle).toBe('@new');
    expect(stale.getCalls).toEqual([INSTANCE]);
  });

  it('fetches a missing author and stores NORMALIZED display values', async () => {
    // The regression this exists for: a signed `display_name` that is empty.
    // Storing it raw made the feed show a nameless card on the next launch, and
    // an equal version is never re-fetched, so it could not heal.
    const h = harness({
      fetched: profile({ version: 3, handle: 'yosia', display_name: '' }),
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(h.getCalls).toEqual([INSTANCE]);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'yosia', handle: '@yosia' });
    // What gets cached is the same normalized pair the live path shows.
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]?.displayName).toBe('yosia');
    expect(h.stored[0]?.handle).toBe('@yosia');
    expect(h.stored[0]?.version).toBe(3);
  });

  it('re-reads the normalized row on the next launch and shows the same name', async () => {
    // Second pass over the cache only (no GET): the stored row must render
    // identically, which is what "normalize once, at write time" guarantees.
    const h = harness({
      fetched: profile({ version: 3, handle: 'yosia', display_name: '' }),
    });
    await resolveFeedProfiles([AUTHOR], h.deps);
    const cachedRow = h.stored[0] as CachedFreenetProfile;

    const second = harness({ rows: [cachedRow] });
    const resolved = await resolveFeedProfiles([AUTHOR], second.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'yosia', handle: '@yosia' });
    expect(second.getCalls).toHaveLength(0);
  });

  it('converges on the contract value when the same version has different content', async () => {
    // A concurrent save loser has its own value cached at version 3 while the
    // contract kept the other device's version 3. A stale re-fetch must replace
    // the cache and the displayed values with the contract's.
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 3,
          handle: '@loser',
          displayName: 'Loser',
          bio: 'loser bio',
          fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
        },
      ],
      fetched: profile({ version: 3, handle: '@winner', display_name: 'Winner', bio: 'winner bio' }),
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'Winner', handle: '@winner' });
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]?.version).toBe(3);
    expect(h.stored[0]?.handle).toBe('@winner');
  });

  it('keeps a cached display name when the profile has one', async () => {
    const h = harness({ fetched: profile({ version: 2, display_name: 'Yosia' }) });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'Yosia', handle: '@yosia' });
    expect(h.stored[0]?.displayName).toBe('Yosia');
  });

  it('refetches a stale row and replaces it with a newer version', async () => {
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 1,
          handle: '@old',
          displayName: 'Old',
          fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
        },
      ],
      fetched: profile({ version: 2, display_name: 'New' }),
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(h.getCalls).toHaveLength(1);
    expect(resolved.get(AUTHOR)?.name).toBe('New');
    expect(h.stored[0]?.version).toBe(2);
  });

  it('never downgrades: an older fetched version keeps the cache', async () => {
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 3,
          handle: '@new',
          displayName: 'New',
          fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
        },
      ],
      fetched: profile({ version: 2, handle: '@new', display_name: 'Stale' }),
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'New', handle: '@new' });
    expect(h.stored).toHaveLength(0);
  });

  it('keeps the cache for an equal version with identical content', async () => {
    const h = harness({
      rows: [
        {
          authorId: AUTHOR,
          version: 3,
          handle: '@new',
          displayName: 'New',
          bio: 'bio',
          fetchedAt: now - FREENET_PROFILE_CACHE_TTL_MS - 1,
        },
      ],
      fetched: profile({ version: 3, handle: '@new', display_name: 'New', bio: 'bio' }),
    });
    const resolved = await resolveFeedProfiles([AUTHOR], h.deps);
    expect(resolved.get(AUTHOR)).toEqual({ name: 'New', handle: '@new' });
    expect(h.stored).toHaveLength(0);
  });

  it('leaves an author without a contract id or a readable profile out', async () => {
    const noId = harness({ instanceId: null });
    expect((await resolveFeedProfiles([AUTHOR], noId.deps)).size).toBe(0);

    const offline = harness({ fetched: null });
    expect((await resolveFeedProfiles([AUTHOR], offline.deps)).size).toBe(0);
    expect(offline.stored).toHaveLength(0);
  });

  it('ignores empty ids and resolves each author once', async () => {
    const h = harness({ rows: [] });
    const resolved = await resolveFeedProfiles(['', AUTHOR, AUTHOR], h.deps);
    expect(h.getCalls).toEqual([INSTANCE]);
    expect(resolved.size).toBe(1);
  });
});

/* ------------------------------------------------------------------------ */
/* Publish flow                                                             */
/* ------------------------------------------------------------------------ */

describe('publishOwnProfile', () => {
  const now = 1_730_000_000_000;

  interface Harness {
    deps: PublishOwnProfileDeps;
    traces: string[];
    published: Array<{ instanceId: string; profile: FreenetProfile }>;
    stored: CachedFreenetProfile[];
    signed: Array<Record<string, unknown>>;
  }

  function harness(
    options: {
      unlocked?: boolean;
      authorId?: string | null;
      profileContractId?: string | null;
      signed?: FreenetProfile | null;
      published?: boolean;
      cachedVersion?: number | null;
      contractVersion?: number | null;
    } = {},
  ): Harness {
    const traces: string[] = [];
    const published: Array<{ instanceId: string; profile: FreenetProfile }> = [];
    const stored: CachedFreenetProfile[] = [];
    const signed: Array<Record<string, unknown>> = [];
    const deps: PublishOwnProfileDeps = {
      fetchStatus: async () => ({
        unlocked: options.unlocked ?? true,
        authorId: options.authorId === undefined ? AUTHOR : options.authorId,
        profileContractId:
          options.profileContractId === undefined ? INSTANCE : options.profileContractId,
      }),
      signProfile: async (input) => {
        signed.push(input as unknown as Record<string, unknown>);
        if (options.signed === null) return null;
        return options.signed ?? profile({ version: input.version });
      },
      contractIdFor: async () => 'instance-derived',
      readContractVersion: async () => options.contractVersion ?? null,
      publish: async (instanceId, value) => {
        published.push({ instanceId, profile: value });
        return options.published ?? true;
      },
      cachedVersion: async () => (options.cachedVersion === undefined ? 2 : options.cachedVersion),
      storeProfile: async (row) => {
        stored.push(row);
      },
      trace: (event) => traces.push(event),
      now: () => now,
    };
    return { deps, traces, published, stored, signed };
  }

  const input = {
    name: 'Yosia',
    bio: 'learning Japanese',
    avatar: '/avatars/1.webp',
    handle: '@yosia',
  };

  it('signs in Rust, sends from the web layer and caches the new version', async () => {
    const h = harness({ cachedVersion: 2 });
    const outcome = await publishOwnProfile(input, h.deps);

    expect(outcome).toBe('published');
    expect(h.signed).toHaveLength(1);
    // Version = cached + 1: the contract refuses an equal or lower one.
    expect(h.signed[0]?.version).toBe(3);
    // The handle is the profile contract's handle, passed through normalized.
    expect(h.signed[0]?.handle).toBe('@yosia');
    // A bundled avatar path is not shared (it is a local file, not bytes).
    expect(h.signed[0]?.avatar).toBeNull();
    expect(h.published).toHaveLength(1);
    expect(h.published[0]?.instanceId).toBe(INSTANCE);
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]?.version).toBe(3);
    expect(h.traces).toContain('freenet_profile_publish');
  });

  it('refuses to publish a placeholder or empty handle (never signs it)', async () => {
    const placeholder = harness();
    expect(
      await publishOwnProfile(
        { ...input, name: 'Kitsune-LJSV', handle: '@kitsune_ljsv' },
        placeholder.deps,
      ),
    ).toBe('skipped-no-handle');
    expect(placeholder.signed).toHaveLength(0);
    expect(placeholder.published).toHaveLength(0);
    expect(placeholder.traces).toContain('freenet_profile_no_handle');

    const barePlaceholder = harness();
    expect(
      await publishOwnProfile(
        { ...input, name: 'Kitsune-LJSV', handle: 'kitsune_ljsv' },
        barePlaceholder.deps,
      ),
    ).toBe('skipped-no-handle');
    expect(barePlaceholder.signed).toHaveLength(0);

    const emptyHandle = harness();
    expect(
      await publishOwnProfile({ ...input, handle: '   ' }, emptyHandle.deps),
    ).toBe('skipped-no-handle');
    expect(emptyHandle.signed).toHaveLength(0);
  });

  it('signs the normalized display name and handle, never raw placeholder input', async () => {
    const h = harness();
    // A placeholder name falls back to the bare handle username in the name.
    expect(
      await publishOwnProfile(
        { ...input, name: 'Kitsune-LJSV', handle: '@yosiakefas' },
        h.deps,
      ),
    ).toBe('published');
    expect(h.signed[0]?.handle).toBe('@yosiakefas');
    expect(h.signed[0]?.displayName).toBe('yosiakefas');

    const leadingAt = harness();
    expect(
      await publishOwnProfile({ ...input, name: '@Yosia', handle: 'yosia' }, leadingAt.deps),
    ).toBe('published');
    expect(leadingAt.signed[0]?.handle).toBe('@yosia');
    expect(leadingAt.signed[0]?.displayName).toBe('Yosia');
  });

  it('publishes the profile handle it is given (the profile contract is the only handle source)', async () => {
    const h = harness();
    const signedInputs: Array<{ handle: string }> = [];
    h.deps.signProfile = async (input) => {
      signedInputs.push({ handle: input.handle });
      return profile({ version: input.version, handle: input.handle });
    };

    expect(await publishOwnProfile({ ...input, handle: 'renamed' }, h.deps)).toBe(
      'published',
    );
    expect(signedInputs[0]?.handle).toBe('@renamed');
    expect(h.published[0]?.profile.handle).toBe('@renamed');
  });

  it('starts at version 1 when nothing is cached and the contract is empty', async () => {
    const h = harness({ cachedVersion: null, contractVersion: null });
    expect(await publishOwnProfile(input, h.deps)).toBe('published');
    expect(h.signed[0]?.version).toBe(1);
  });

  it('continues from the contract version when the cache lost its row', async () => {
    // A reset/cleared SQLite cache must not restart the profile at version 1:
    // the contract would reject every later update (strict monotonicity).
    const h = harness({ cachedVersion: null, contractVersion: 7 });
    expect(await publishOwnProfile(input, h.deps)).toBe('published');
    expect(h.signed[0]?.version).toBe(8);
  });

  it('uses whichever of contract and cache is newer', async () => {
    // Cache ahead of the contract (a publish that landed locally but not on the
    // network): the cache wins, so the retry still increases.
    const ahead = harness({ cachedVersion: 5, contractVersion: 2 });
    expect(await publishOwnProfile(input, ahead.deps)).toBe('published');
    expect(ahead.signed[0]?.version).toBe(6);

    // Contract ahead of the cache: the contract wins.
    const behind = harness({ cachedVersion: 2, contractVersion: 5 });
    expect(await publishOwnProfile(input, behind.deps)).toBe('published');
    expect(behind.signed[0]?.version).toBe(6);
  });

  it('falls back to the cache when the contract cannot be read', async () => {
    const h = harness({ cachedVersion: 4, contractVersion: null });
    expect(await publishOwnProfile(input, h.deps)).toBe('published');
    expect(h.signed[0]?.version).toBe(5);
  });

  it('skips silently when the identity is locked', async () => {
    const h = harness({ unlocked: false });
    expect(await publishOwnProfile(input, h.deps)).toBe('skipped-locked');
    expect(h.signed).toHaveLength(0);
    expect(h.published).toHaveLength(0);
    expect(h.traces).toEqual(['freenet_profile_locked']);
  });

  it('skips silently when there is no identity at all', async () => {
    const h = harness({ authorId: null });
    expect(await publishOwnProfile(input, h.deps)).toBe('skipped-no-identity');
    expect(h.published).toHaveLength(0);
  });

  it('derives the instance id when the status has none', async () => {
    const h = harness({ profileContractId: null });
    expect(await publishOwnProfile(input, h.deps)).toBe('published');
    expect(h.published[0]?.instanceId).toBe('instance-derived');
  });

  it('skips when the profile contract is not bundled', async () => {
    const h = harness({ profileContractId: null });
    // A status without an instance id plus a runtime that cannot derive one.
    h.deps.contractIdFor = async () => null;
    expect(await publishOwnProfile(input, h.deps)).toBe('skipped-no-contract');
    expect(h.published).toHaveLength(0);
  });

  it('reports a signing failure without touching the network', async () => {
    const h = harness({ signed: null });
    expect(await publishOwnProfile(input, h.deps)).toBe('sign-failed');
    expect(h.published).toHaveLength(0);
    expect(h.traces).toContain('freenet_profile_sign_failed');
  });

  it('reports a failed publish and does not cache the version', async () => {
    const h = harness({ published: false });
    expect(await publishOwnProfile(input, h.deps)).toBe('publish-failed');
    expect(h.stored).toHaveLength(0);
    expect(h.traces).toContain('freenet_profile_publish_failed');
  });

  it('passes the author id to the signer as the expected author (TOCTOU guard)', async () => {
    const h = harness({ cachedVersion: 2 });
    const seen: Array<string | undefined> = [];
    const original = h.deps.signProfile;
    h.deps.signProfile = (signInput, expectedAuthorId) => {
      seen.push(expectedAuthorId);
      return original(signInput);
    };
    expect(await publishOwnProfile(input, h.deps)).toBe('published');
    expect(seen).toEqual([AUTHOR]);
  });

  it('truncates over-cap name and bio instead of failing the whole update', async () => {
    const h = harness();
    await publishOwnProfile(
      { ...input, name: 'n'.repeat(100), bio: 'b'.repeat(400) },
      h.deps,
    );
    expect((h.signed[0]?.displayName as string).length).toBe(64);
    expect((h.signed[0]?.bio as string).length).toBe(360);
  });
});

/* ------------------------------------------------------------------------ */
/* WS client                                                                */
/* ------------------------------------------------------------------------ */

interface ScriptedSocket {
  getCalls: string[];
  updateCalls: number;
  closed: boolean;
  handler: { onOpen: () => void };
}

describe('FreenetProfileClient', () => {
  let clients: FreenetProfileClient[] = [];

  afterEach(() => {
    for (const client of clients) client.disconnect();
    clients = [];
  });

  /** A scripted node that answers GETs with `state` and records updates. */
  function node(
    state: unknown,
    options: { open?: boolean; afterUpdate?: unknown; rejectUpdate?: boolean } = {},
  ) {
    const sockets: ScriptedSocket[] = [];
    let current: unknown = state;
    const factory = (_url: string, handler: { onOpen: () => void }) => {
      const socket: ScriptedSocket = {
        getCalls: [],
        updateCalls: 0,
        closed: false,
        handler,
      };
      sockets.push(socket);
      if (options.open !== false) handler.onOpen();
      return {
        get: async () => {
          socket.getCalls.push('get');
          return { state: encode(current) };
        },
        update: async () => {
          socket.updateCalls += 1;
          if (options.rejectUpdate === true) {
            throw new Error('node rejected the delta');
          }
          if (options.afterUpdate !== undefined) current = options.afterUpdate;
          return { summary: [] };
        },
        disconnect: async () => {
          socket.closed = true;
        },
      } as unknown as FreenetProfileConnection;
    };
    return { sockets, factory };
  }

  function build(
    state: unknown,
    options: { open?: boolean; afterUpdate?: unknown; rejectUpdate?: boolean } = {},
  ) {
    const scripted = node(state, options);
    const client = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: scripted.factory as never,
    });
    clients.push(client);
    return { ...scripted, client };
  }

  it('reads a profile through the contract instance id', async () => {
    const { client } = build(profile());
    const read = await client.getProfile(INSTANCE);
    expect(read?.version).toBe(3);
    expect(read?.display_name).toBe('Yosia');
  });

  it('returns null for an unpublished instance', async () => {
    expect(await build(null).client.getProfile(INSTANCE)).toBeNull();
  });

  it('normalizes the 4-byte "null" state and a missing contract to unpublished (not invalid)', async () => {
    // A never-published contract stores `b"null"` (4 bytes): it is EMPTY, not
    // a corrupt/invalid profile (the retired-profile migration relies on that).
    const rawNull = build(null);
    expect(rawNull.sockets.length).toBe(0);
    expect(await rawNull.client.getState(INSTANCE, AUTHOR)).toEqual({
      ok: true,
      state: null,
      emptyReason: 'null-state',
    });
    expect(await rawNull.client.getProfile(INSTANCE, AUTHOR)).toBeNull();

    // A node that does not host the instance (older retired generation) reports
    // "not found": that is unpublished too, NOT a transport failure.
    const missing = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        handler.onOpen();
        return {
          get: async () => {
            throw new Error('Contract not found');
          },
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetProfileConnection;
      }) as never,
    });
    clients.push(missing);
    expect(await missing.getState(INSTANCE, AUTHOR)).toEqual({
      ok: true,
      state: null,
      emptyReason: 'not-found',
    });

    // A real transport error still stays a failed read.
    const broken = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        handler.onOpen();
        return {
          get: async () => {
            throw new Error('connection reset by peer');
          },
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetProfileConnection;
      }) as never,
    });
    clients.push(broken);
    expect(await broken.getState(INSTANCE, AUTHOR)).toEqual({
      ok: false,
      reason: 'transport',
    });
  });

  it('returns null when the socket cannot even be created', async () => {
    // A node that is not listening surfaces as a construction failure; the
    // client reports "no profile" instead of throwing into the feed. (The
    // connect TIMEOUT path is the timeline client's, covered by its own suite —
    // waiting for it here would just make this file 5 s slower.)
    const factory = () => {
      throw new Error('connection refused');
    };
    const client = new FreenetProfileClient({ createConnection: factory as never });
    clients.push(client);
    expect(await client.getProfile(INSTANCE)).toBeNull();
    expect(await client.getState(INSTANCE, AUTHOR)).toEqual({
      ok: false,
      reason: 'transport',
    });
  });

  it('serializes GETs: a second read does not overtake the first', async () => {
    const { client, sockets } = build(profile());
    const [first, second] = await Promise.all([
      client.getProfile(INSTANCE),
      client.getProfile(INSTANCE),
    ]);
    expect(first?.version).toBe(3);
    expect(second?.version).toBe(3);
    // One socket, one GET at a time — the stdlib carries no request id.
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.getCalls).toHaveLength(2);
  });

  it('sends a signed profile as one delta update and verifies acceptance by re-GET', async () => {
    const published = profile({ version: 4, display_name: 'New Name' });
    const { client, sockets } = build(null, { afterUpdate: published });
    expect(await client.publishProfile(INSTANCE, published)).toBe(true);
    expect(sockets[0]?.updateCalls).toBe(1);
    // The acceptance check re-read the contract after the update.
    expect(sockets[0]?.getCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('reports a rejected/lost publish as false when the contract holds different content', async () => {
    // The update promise resolved, but the contract kept another device's
    // version-4 profile (concurrent save loser): must NOT report success.
    const mine = profile({ version: 4, display_name: 'Loser', handle: '@loser' });
    const winner = profile({ version: 4, display_name: 'Winner', handle: '@winner' });
    const lost = build(null, { afterUpdate: winner });
    expect(await lost.client.publishProfile(INSTANCE, mine)).toBe(false);
    // A node that silently drops the update (state still unpublished) is false.
    const dropped = build(null);
    expect(await dropped.client.publishProfile(INSTANCE, mine)).toBe(false);
    // A content mismatch on bio/avatar_mime is a rejection too.
    const wrongBio = build(null, {
      afterUpdate: profile({ version: 4, display_name: 'Loser', handle: '@loser', bio: 'other' }),
    });
    expect(await wrongBio.client.publishProfile(INSTANCE, mine)).toBe(false);
  });

  it('forwards the author id to the strict state decoder', async () => {
    const calls: Array<{ bytes: number[]; authorId?: string }> = [];
    const eb1 = [0x45, 0x42, 0x31, 0x00];
    const client = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        handler.onOpen();
        return {
          get: async () => ({ state: eb1 }),
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetProfileConnection;
      }) as never,
      decodeState: async (bytes, authorId) => {
        calls.push({ bytes: Array.from(bytes), authorId });
        return encode(profile());
      },
    });
    clients.push(client);
    expect((await client.getProfile(INSTANCE, AUTHOR))?.version).toBe(3);
    expect(calls[0]?.authorId).toBe(AUTHOR);
    // A strict decoder refusal is a failed read (never "unpublished").
    const rejecting = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        handler.onOpen();
        return {
          get: async () => ({ state: eb1 }),
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetProfileConnection;
      }) as never,
      decodeState: async () => null,
    });
    clients.push(rejecting);
    expect(await rejecting.getState(INSTANCE, AUTHOR)).toEqual({ ok: false, reason: 'invalid' });
    expect(await rejecting.getProfile(INSTANCE, AUTHOR)).toBeNull();
  });

  it('keeps a non-null unparseable state (never normalizes it to empty)', async () => {
    const corrupt = Array.from(new TextEncoder().encode('{"corrupt":true}'));
    const client = new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        handler.onOpen();
        return {
          get: async () => ({ state: corrupt }),
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetProfileConnection;
      }) as never,
    });
    clients.push(client);
    const read = await client.getState(INSTANCE, AUTHOR);
    expect(read.ok).toBe(true);
    if (read.ok) {
      // Non-null state: the runtime must NOT treat this as "empty to publish".
      expect(read.state).not.toBeNull();
      expect(parseFreenetProfileState(read.state)).toBeNull();
    }
  });

  it('reports a publish failure instead of throwing', async () => {
    const factory = (_url: string, handler: { onOpen: () => void }) => {
      handler.onOpen();
      return {
        get: async () => ({ state: [] }),
        update: async () => {
          throw new Error('node rejected the delta');
        },
        disconnect: async () => undefined,
      } as unknown as FreenetProfileConnection;
    };
    const client = new FreenetProfileClient({ createConnection: factory as never });
    clients.push(client);
    expect(await client.publishProfile(INSTANCE, profile())).toBe(false);
  });

  it('reconnects after the node drops the socket', async () => {
    const { client, sockets } = build(profile());
    expect(await client.getProfile(INSTANCE)).not.toBeNull();
    // The node goes away; the next read must open a fresh socket, not hang.
    (sockets[0] as unknown as { handler: { onClose?: () => void } }).handler.onClose?.();
    expect(await client.getProfile(INSTANCE)).not.toBeNull();
    expect(sockets).toHaveLength(2);
  });

  it('refuses a publish when the instance id is not a contract id', async () => {
    const { client } = build(profile());
    expect(await client.publishProfile('not a contract id', profile())).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* Sanity: the module's own exports stay consistent                         */
/* ------------------------------------------------------------------------ */

describe('caps', () => {
  it('mirrors the contract byte caps', () => {
    // Kept in one place here so a contract change that is not reflected in the
    // client shows up as a failing test rather than as silent rejections.
    expect(FREENET_PROFILE_MAX_AVATAR_BYTES).toBe(64 * 1024);
    expect(FREENET_PROFILE_CACHE_TTL_MS).toBeGreaterThan(0);
  });
});

describe('resolvePublishHandle', () => {
  it('prefers an explicit local username over the cached contract handle (owner rename)', () => {
    // The owner just renamed the username locally; the cached profile contract
    // row still holds the OLD handle. The rename must be published, not the
    // stale contract value.
    expect(
      resolvePublishHandle('Yoshia Kefasu', 'yosiakefas', '@yoshia_kefasu', '20261226.000001'),
    ).toBe('@yosiakefas');
    expect(
      resolvePublishHandle('Yoshia Kefasu', '20261226.000001', '@yoshia_kefasu', '20261226.000001'),
    ).toBe('@20261226.000001');
  });

  it('falls back to the profile contract handle when the local username is legacy-derived', () => {
    // `yoshia_kefasu` is the slug an old build derived from the display name:
    // it is not a handle, so the contract handle wins.
    expect(
      resolvePublishHandle('Yoshia Kefasu', 'yoshia_kefasu', '@yosiakefas', '20261226.000001'),
    ).toBe('@yosiakefas');
    expect(
      resolvePublishHandle('Yoshia Kefasu', '', 'yosiakefas', '20261226.000001'),
    ).toBe('@yosiakefas');
  });

  it('never publishes a legacy derived username when the contract is empty — uses the automatic ID', () => {
    expect(
      resolvePublishHandle('Yoshia Kefasu', 'yoshia_kefasu', null, '20261226.000001'),
    ).toBe('@20261226.000001');
    expect(
      resolvePublishHandle('Yoshia Kefasu', '', null, '20261226.000001'),
    ).toBe('@20261226.000001');
  });
});

/* ------------------------------------------------------------------------ */
/* History + updated_at presence replacement                                 */
/* ------------------------------------------------------------------------ */

import {
  FREENET_AUTHOR_DORMANT_MS,
  appendProfileHistory,
  filterDormantAuthors,
  isAuthorDormant,
  profileLastActiveAt,
} from '@/features/timeline/freenet-profile';

describe('profile history (append-only)', () => {
  it('defaults missing history to [] and rejects empty/duplicate entries', () => {
    const parsed = parseFreenetProfile(profile());
    expect(parsed?.history).toEqual([]);
    expect(parseFreenetProfile(profile({ history: ['id-1', 'id-2'] }))?.history).toEqual([
      'id-1',
      'id-2',
    ]);
    expect(parseFreenetProfile(profile({ history: [''] }))).toBeNull();
    expect(parseFreenetProfile(profile({ history: ['x', 'x'] }))).toBeNull();
  });

  it('appendProfileHistory appends only new ids in order', () => {
    expect(appendProfileHistory(['a', 'b'], ['b', 'c', 'a', 'd'])).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    expect(appendProfileHistory(['a'], [])).toEqual(['a']);
  });
});

describe('presence via profile updated_at', () => {
  const now = 1_800_000_000_000;

  it('reads lastActiveAt from updated_at', () => {
    expect(profileLastActiveAt(profile({ updated_at: now - 1000 }))).toBe(now - 1000);
    expect(profileLastActiveAt(null)).toBeNull();
  });

  it('unknown lastActiveAt is Active; exactly 30 days is Active; older is Dormant', () => {
    expect(isAuthorDormant(undefined, now)).toBe(false);
    expect(isAuthorDormant(null, now)).toBe(false);
    expect(isAuthorDormant(now - FREENET_AUTHOR_DORMANT_MS, now)).toBe(false);
    expect(isAuthorDormant(now - FREENET_AUTHOR_DORMANT_MS - 1, now)).toBe(true);
  });

  it('filterDormantAuthors keeps local rows and unknown authors, drops only dormant', () => {
    const items = [
      { id: 'local', authorId: undefined },
      { id: 'unknown', authorId: 'u' },
      { id: 'fresh', authorId: 'f' },
      { id: 'old', authorId: 'o' },
    ];
    const lastActive = new Map<string, number>([
      ['f', now - 1000],
      ['o', now - FREENET_AUTHOR_DORMANT_MS - 1000],
    ]);
    expect(filterDormantAuthors(items, lastActive, now).map((i) => i.id)).toEqual([
      'local',
      'unknown',
      'fresh',
    ]);
  });

  it('publishOwnProfile always signs history: [] (no write-only History accumulation)', async () => {
    const signedInputs: Array<{
      history: string[];
      updatedAt: number;
      previousUpdatedAt?: number;
    }> = [];
    const deps: PublishOwnProfileDeps = {
      fetchStatus: async () => ({
        unlocked: true,
        authorId: AUTHOR,
        profileContractId: INSTANCE,
      }),
      signProfile: async (input) => {
        signedInputs.push({
          history: input.history,
          updatedAt: input.updatedAt,
          ...(input.previousUpdatedAt !== undefined
            ? { previousUpdatedAt: input.previousUpdatedAt }
            : {}),
        });
        return profile({ version: input.version, history: input.history });
      },
      contractIdFor: async () => INSTANCE,
      readContractVersion: async () => 3,
      readContractHistory: async () => ['old-1', 'old-2'],
      readContractUpdatedAt: async () => 1_700_000_000_000,
      publish: async () => true,
      cachedVersion: async () => 3,
      storeProfile: async () => undefined,
      trace: () => undefined,
      now: () => 1_800_000_000_000,
    };
    const outcome = await publishOwnProfile(
      {
        name: 'Yosia',
        bio: 'bio',
        avatar: '/avatars/1.webp',
        handle: '@yosia',
        historyIds: ['old-2', 'new-1'],
      },
      deps,
    );
    expect(outcome).toBe('published');
    expect(signedInputs[0]).toEqual({
      history: [],
      updatedAt: 1_800_000_000_000,
      previousUpdatedAt: 1_700_000_000_000,
    });
  });

  it('passes an explicit input.previousUpdatedAt through to the signer', async () => {
    const seen: Array<number | undefined> = [];
    const deps: PublishOwnProfileDeps = {
      fetchStatus: async () => ({
        unlocked: true,
        authorId: AUTHOR,
        profileContractId: INSTANCE,
      }),
      signProfile: async (input) => {
        seen.push(input.previousUpdatedAt);
        return profile({ version: input.version, history: input.history });
      },
      contractIdFor: async () => INSTANCE,
      readContractVersion: async () => 3,
      readContractHistory: async () => [],
      readContractUpdatedAt: async () => 999,
      publish: async () => true,
      cachedVersion: async () => 3,
      storeProfile: async () => undefined,
      trace: () => undefined,
      now: () => 1_800_000_000_000,
    };
    expect(
      await publishOwnProfile(
        {
          name: 'Yosia',
          bio: 'bio',
          avatar: '/avatars/1.webp',
          handle: '@yosia',
          previousUpdatedAt: 1234,
        },
        deps,
      ),
    ).toBe('published');
    expect(seen).toEqual([1234]);
  });
});

/* ------------------------------------------------------------------------ */
/* Wave 2B-2: retired profile auto-migration + verified acceptance           */
/* ------------------------------------------------------------------------ */

import {
  latestActivityAt,
  migrateRetiredProfileWith,
  profileAcceptedByContract,
} from '@/features/timeline/freenet-profile';
import { deriveLastActivityFromRecords } from '@/features/timeline/freenet-activity';

describe('profileAcceptedByContract', () => {
  it('matches version + content fields and rejects any content divergence', () => {
    const stored = profile({ version: 4, display_name: 'A', bio: 'b' });
    expect(profileAcceptedByContract(stored, profile({ version: 4, display_name: 'A', bio: 'b' }))).toBe(true);
    expect(profileAcceptedByContract(stored, profile({ version: 5, display_name: 'A', bio: 'b' }))).toBe(false);
    expect(profileAcceptedByContract(stored, profile({ version: 4, display_name: 'B', bio: 'b' }))).toBe(false);
    expect(profileAcceptedByContract(stored, profile({ version: 4, display_name: 'A', bio: 'c' }))).toBe(false);
    expect(profileAcceptedByContract(stored, profile({ version: 4, handle: '@other' }))).toBe(false);
    expect(
      profileAcceptedByContract(stored, profile({ version: 4, avatar: 'aGVsbG8=', avatar_mime: 'image/webp' })),
    ).toBe(false);
  });
});

describe('migrateRetiredProfileWith (contract rotation auto-migration)', () => {
  const CURRENT = 'CURRENT_INSTANCE';
  const RETIRED_NEW = 'RETIRED_NEW';
  const RETIRED_OLD = 'RETIRED_OLD';

  function harness(options: {
    current?: FreenetProfile | null;
    retired?: Record<string, FreenetProfile | null>;
    retiredIds?: string[];
    alreadyMigrated?: boolean;
    publishOk?: boolean;
    /** Raw GET outcome overrides per instance id (for transport/invalid tests). */
    readOverrides?: Record<
      string,
      { ok: true; state: number[] | null } | { ok: false; reason?: 'transport' | 'invalid' }
    >;
  }) {
    const marked: string[] = [];
    const published: Array<{ instanceId: string; profile: FreenetProfile; authorId?: string }> = [];
    const reads: string[] = [];
    const traces: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const deps = {
      authorId: AUTHOR,
      currentInstanceId: CURRENT,
      isAlreadyMigrated: () => options.alreadyMigrated === true,
      markMigrated: (id: string) => marked.push(id),
      retiredInstanceIds: async () => options.retiredIds ?? [RETIRED_NEW, RETIRED_OLD],
      getState: async (instanceId: string) => {
        reads.push(instanceId);
        const override = options.readOverrides?.[instanceId];
        if (override !== undefined) return override;
        if (instanceId === CURRENT) {
          return {
            ok: true as const,
            state: options.current == null ? null : encode(options.current),
          };
        }
        const profile = options.retired?.[instanceId] ?? null;
        return {
          ok: true as const,
          state: profile === null ? null : encode(profile),
        };
      },
      publishProfile: async (instanceId: string, value: FreenetProfile, authorId?: string) => {
        published.push({ instanceId, profile: value, authorId });
        return options.publishOk ?? true;
      },
      trace: (event: string, data?: Record<string, unknown>) => traces.push({ event, data }),
    };
    return { deps, marked, published, reads, traces };
  }

  it('does nothing when the current contract already holds a profile', async () => {
    const h = harness({ current: profile({ version: 2 }) });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('skipped-not-needed');
    expect(h.published).toHaveLength(0);
    expect(h.marked).toHaveLength(0);
    expect(h.reads).toEqual([CURRENT]);
  });

  it('re-publishes the newest valid retired profile to the current contract and marks on success', async () => {
    const newest = profile({ version: 7, handle: '@migrated', display_name: 'Migrated' });
    const oldest = profile({ version: 2, handle: '@old' });
    const h = harness({
      retired: { [RETIRED_NEW]: newest, [RETIRED_OLD]: oldest },
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('migrated');
    expect(h.published).toEqual([{ instanceId: CURRENT, profile: newest, authorId: AUTHOR }]);
    expect(h.marked).toEqual([AUTHOR]);
    expect(h.reads).toEqual([CURRENT, RETIRED_NEW]);
    expect(h.traces.map((t) => t.event)).toContain('freenet_profile_retired_migrated');
  });

  it('falls through to an older retired generation when the newest is empty/invalid', async () => {
    const oldest = profile({ version: 1, handle: '@oldest' });
    const h = harness({
      retired: { [RETIRED_NEW]: null, [RETIRED_OLD]: oldest },
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('migrated');
    expect(h.published[0]?.profile).toEqual(oldest);
    expect(h.reads).toEqual([CURRENT, RETIRED_NEW, RETIRED_OLD]);
  });

  it('does not mark completion when the re-publish fails (retries next pass)', async () => {
    const h = harness({
      retired: { [RETIRED_NEW]: profile({ version: 5 }) },
      publishOk: false,
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('publish-failed');
    expect(h.marked).toHaveLength(0);
    expect(h.traces.map((t) => t.event)).toContain(
      'freenet_profile_retired_migration_publish_failed',
    );
  });

  it('skips immediately when a previous migration is already marked done', async () => {
    const h = harness({ alreadyMigrated: true, retired: { [RETIRED_NEW]: profile() } });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('skipped-done');
    expect(h.reads).toEqual([]);
    expect(h.published).toHaveLength(0);
  });

  it('reports no-retired-profile without marking when no retired generation has a profile', async () => {
    const h = harness({ retired: { [RETIRED_NEW]: null, [RETIRED_OLD]: null } });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('no-retired-profile');
    expect(h.marked).toHaveLength(0);
    expect(h.published).toHaveLength(0);
  });

  it('aborts fail-closed when the CURRENT contract GET fails (transport OR invalid)', async () => {
    const transport = harness({
      retired: { [RETIRED_NEW]: profile({ version: 5 }) },
      readOverrides: { [CURRENT]: { ok: false, reason: 'transport' } },
    });
    expect(await migrateRetiredProfileWith(transport.deps)).toBe('read-failed');
    expect(transport.published).toHaveLength(0);
    expect(transport.marked).toHaveLength(0);
    // Only the current contract was read: no retired GET after the failure.
    expect(transport.reads).toEqual([CURRENT]);
    expect(transport.traces.map((t) => t.event)).toContain(
      'freenet_profile_retired_migration_current_unreadable',
    );

    const invalid = harness({
      retired: { [RETIRED_NEW]: profile({ version: 5 }) },
      readOverrides: { [CURRENT]: { ok: false, reason: 'invalid' } },
    });
    expect(await migrateRetiredProfileWith(invalid.deps)).toBe('read-failed');
    expect(invalid.published).toHaveLength(0);
    expect(invalid.marked).toHaveLength(0);
  });

  it('treats a retired generation storing "null" bytes as empty (no retired_invalid)', async () => {
    const h = harness({
      retired: { [RETIRED_NEW]: null, [RETIRED_OLD]: null },
      // `getState` normalizes literal `null` bytes to `state: null`; the
      // migration sees the same contract as production.
      readOverrides: {
        [RETIRED_NEW]: { ok: true, state: null },
        [RETIRED_OLD]: { ok: true, state: null },
      },
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('no-retired-profile');
    expect(h.published).toHaveLength(0);
    expect(h.marked).toHaveLength(0);
    expect(h.traces.map((t) => t.event)).not.toContain(
      'freenet_profile_retired_migration_retired_invalid',
    );
  });

  it('aborts WITHOUT falling through to an older generation when a retired GET has a transport failure', async () => {
    // The newest retired generation fails with a transport error while an OLDER
    // generation holds a valid profile: must NOT publish the older profile nor
    // mark completion (a transient failure must retry next pass).
    const h = harness({
      retired: { [RETIRED_NEW]: null, [RETIRED_OLD]: profile({ version: 1 }) },
      readOverrides: { [RETIRED_NEW]: { ok: false, reason: 'transport' } },
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('read-failed');
    expect(h.published).toHaveLength(0);
    expect(h.marked).toHaveLength(0);
    // Stopped at the failed newest generation: the older one was never read.
    expect(h.reads).toEqual([CURRENT, RETIRED_NEW]);
    expect(h.traces.map((t) => t.event)).toContain(
      'freenet_profile_retired_migration_retired_unreadable',
    );
  });

  it('skips only an INVALID retired generation and continues to the older one (traced)', async () => {
    const oldest = profile({ version: 1, handle: '@oldest' });
    const h = harness({
      retired: { [RETIRED_NEW]: null, [RETIRED_OLD]: oldest },
      readOverrides: { [RETIRED_NEW]: { ok: false, reason: 'invalid' } },
    });
    expect(await migrateRetiredProfileWith(h.deps)).toBe('migrated');
    expect(h.published[0]?.profile).toEqual(oldest);
    expect(h.marked).toEqual([AUTHOR]);
    expect(h.reads).toEqual([CURRENT, RETIRED_NEW, RETIRED_OLD]);
    expect(h.traces.map((t) => t.event)).toContain(
      'freenet_profile_retired_migration_retired_invalid',
    );
  });
});

describe('placeholder handles, latest identity and self display', () => {
  it('isPlaceholderHandle matches legacy placeholder handles and empty', () => {
    expect(isPlaceholderHandle('@kitsune_ljsv')).toBe(true);
    expect(isPlaceholderHandle('kitsune-ljsv')).toBe(true);
    expect(isPlaceholderHandle('Kitsune-AB12')).toBe(true);
    expect(isPlaceholderHandle('')).toBe(true);
    expect(isPlaceholderHandle('   ')).toBe(true);
    expect(isPlaceholderHandle('@yosiakefas')).toBe(false);
    expect(isPlaceholderHandle('kitsune')).toBe(false);
    expect(isPlaceholderName('Kitsune-LJSV')).toBe(true);
    expect(isPlaceholderName('@kitsune_ljsv')).toBe(true);
    expect(isPlaceholderName('Yoshia Kefasu')).toBe(false);
  });

  it('normalizeProfileDisplay never emits a placeholder name or handle', () => {
    expect(normalizeProfileDisplay('Kitsune-LJSV', '@kitsune_ljsv')).toEqual({
      name: '',
      handle: '',
    });
    expect(normalizeProfileDisplay('Kitsune-LJSV', '@yosiakefas')).toEqual({
      name: 'yosiakefas',
      handle: '@yosiakefas',
    });
    expect(normalizeProfileDisplay('Yoshia Kefasu', '@kitsune_ljsv')).toEqual({
      name: 'Yoshia Kefasu',
      handle: '',
    });
  });

  it('resolvePublishHandle never publishes a placeholder handle', () => {
    expect(
      resolvePublishHandle('Yoshia Kefasu', 'kitsune_ljsv', '@kitsune_ljsv', '20261226.000123'),
    ).toBe('@20261226.000123');
    expect(
      resolvePublishHandle('Yoshia Kefasu', '', '@kitsune_ljsv', '20261226.000123'),
    ).toBe('@20261226.000123');
    expect(resolvePublishHandle('Yoshia Kefasu', 'yosiakefas', null, '20261226.000123')).toBe(
      '@yosiakefas',
    );
  });

  it('shows the latest own profile on old posts via the profiles map (placeholder never wins)', () => {
    const post = {
      authorId: AUTHOR,
      authorName: 'Kitsune-LJSV',
      authorHandle: '@kitsune_ljsv',
    };
    // The latest profile in the map beats the post's signed placeholder values.
    expect(
      postDisplay(post, new Map([[AUTHOR, { name: 'Yoshia Kefasu', handle: '@yosiakefas' }]])),
    ).toEqual({ name: 'Yoshia Kefasu', handle: '@yosiakefas' });
    // A placeholder profile entry is never adopted.
    expect(
      postDisplay(
        post,
        new Map([[AUTHOR, { name: 'Kitsune-LJSV', handle: '@kitsune_ljsv' }]]),
      ),
    ).toEqual({ name: '', handle: '' });
    // Another author's profile never applies.
    expect(
      postDisplay(post, new Map([[OTHER_AUTHOR, { name: 'Not Me', handle: '@notme' }]])),
    ).toEqual({ name: '', handle: '' });
  });

  it('keeps a known real name even when its handle degraded to a placeholder', () => {
    const post = {
      authorId: AUTHOR,
      authorName: '@old_uid',
      authorHandle: '@old_uid',
    };
    expect(
      postDisplay(post, new Map([[AUTHOR, { name: 'Yoshia Kefasu', handle: '@kitsune_ljsv' }]])),
    ).toEqual({ name: 'Yoshia Kefasu', handle: '' });
  });

  it('never rolls back to an old UID/name when a newer profile exists', () => {
    const oldPost = {
      authorId: AUTHOR,
      authorName: 'Old Name',
      authorHandle: '@old_uid',
    };
    const latest = new Map([[AUTHOR, { name: 'Yoshia Kefasu', handle: '@yosiakefas' }]]);
    expect(postDisplay(oldPost, latest)).toEqual({
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
    });
    // A post whose signed values are placeholders still resolves to latest.
    expect(
      postDisplay(
        { authorId: AUTHOR, authorName: 'Kitsune-LJSV', authorHandle: '@kitsune_ljsv' },
        latest,
      ),
    ).toEqual({ name: 'Yoshia Kefasu', handle: '@yosiakefas' });
  });
});

describe('auto-publish into an empty profile contract', () => {
  it('allows null-state always, but not-found only without a cached remote profile', () => {
    const nullState = { ok: true as const, state: null, emptyReason: 'null-state' as const };
    const notFound = { ok: true as const, state: null, emptyReason: 'not-found' as const };
    // Hosted & genuinely unpublished: safe to publish from the local profile.
    expect(canAutoPublishIntoEmptyContract(nullState, false)).toBe(true);
    expect(canAutoPublishIntoEmptyContract(nullState, true)).toBe(true);
    // Cold-start NotFound with a cached remote profile (v2 @latest_uid): the
    // node may simply not have received the newer remote state yet — never
    // push over it with an older local UID.
    expect(canAutoPublishIntoEmptyContract(notFound, true)).toBe(false);
    // NotFound with NO cache history: still a genuinely empty identity.
    expect(canAutoPublishIntoEmptyContract(notFound, false)).toBe(true);
    // A readable profile or a failed read never triggers auto-publish.
    expect(
      canAutoPublishIntoEmptyContract({ ok: true, state: [123] }, false),
    ).toBe(false);
    expect(
      canAutoPublishIntoEmptyContract({ ok: false, reason: 'transport' }, false),
    ).toBe(false);
    expect(canAutoPublishIntoEmptyContract({ ok: false, reason: 'invalid' }, false)).toBe(
      false,
    );
  });
});

describe('activity decay: profile.updated_at vs timeline records', () => {
  const now = 1_800_000_000_000;

  it('latestActivityAt takes the max of both clocks and tolerates either being unknown', () => {
    expect(latestActivityAt(1000, 2000)).toBe(2000);
    expect(latestActivityAt(3000, 2000)).toBe(3000);
    expect(latestActivityAt(null, 2000)).toBe(2000);
    expect(latestActivityAt(1000, undefined)).toBe(1000);
    expect(latestActivityAt(null, null)).toBeNull();
    expect(latestActivityAt(Number.NaN, Number.NaN)).toBeNull();
  });

  it('profileLastActiveAt uses max(updated_at, latest timeline record)', () => {
    // An author who never edits their profile but posts daily stays Active.
    const staleProfile = profile({ updated_at: now - FREENET_AUTHOR_DORMANT_MS - 1000 });
    const lastActive = profileLastActiveAt(staleProfile, now - 1000);
    expect(lastActive).toBe(now - 1000);
    expect(isAuthorDormant(lastActive, now)).toBe(false);
    // A stale timeline record does not hide a fresh profile clock either.
    const freshProfile = profile({ updated_at: now - 1000 });
    expect(profileLastActiveAt(freshProfile, now - FREENET_AUTHOR_DORMANT_MS - 1000)).toBe(
      now - 1000,
    );
    // Unknown timeline activity keeps the profile clock.
    expect(profileLastActiveAt(staleProfile, undefined)).toBe(
      now - FREENET_AUTHOR_DORMANT_MS - 1000,
    );
  });

  it('clamps a future (clock-skewed) timestamp so it cannot pin an author Active', () => {
    // A future timestamp clamps to now → age 0 → Active (never negative age),
    // and a nonsense nowMs stays fail-open.
    expect(isAuthorDormant(now + 60_000, now)).toBe(false);
    expect(isAuthorDormant(now, Number.NaN)).toBe(false);
  });

  it('remote post/reply/like activity keeps a >30-day-unedited profile Active (not dormant)', () => {
    // The profile was last edited 40 days ago, but the author is active on the
    // timeline (remote post + reply + like): decay must use max(profile, timeline).
    const staleProfile = profile({ updated_at: now - 40 * 24 * 60 * 60 * 1000 });
    const remoteRecords = [
      { author: AUTHOR, kind: 'post', created_at: now - 5 * 24 * 60 * 60 * 1000 },
      { author: AUTHOR, kind: 'reply', created_at: now - 2 * 24 * 60 * 60 * 1000 },
      { author: AUTHOR, kind: 'like', created_at: now - 1 * 24 * 60 * 60 * 1000 },
    ];
    const latestByAuthor = deriveLastActivityFromRecords(remoteRecords, now);
    const lastActive = profileLastActiveAt(staleProfile, latestByAuthor.get(AUTHOR));
    expect(lastActive).toBe(now - 1 * 24 * 60 * 60 * 1000);
    expect(isAuthorDormant(lastActive, now)).toBe(false);
    // Without the timeline records the same profile IS dormant.
    expect(isAuthorDormant(profileLastActiveAt(staleProfile), now)).toBe(true);
  });
});
