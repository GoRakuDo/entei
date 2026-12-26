/**
 * Tests for the Freenet person bundle layer (docs §10.16, Web wiring).
 * ---------------------------------------------------------------------------
 * No Rust process and no node is started: the pure rules and flows are called
 * directly and the WS client is driven through a scripted connection. What
 * matters here:
 * - wire parse/encode is fail-closed (a bundle the contract would reject is
 *   dropped),
 * - the next version is `max(contract, local) + 1`,
 * - a verified GET reflects the bundle locally (profile / likes / posts),
 * - the publish sign input matches the contract fields and `freenet_person_sign_bundle`
 *   parameter names, and a failed GET abandons the publish,
 * - every failure is fail-soft (traced, never thrown).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  PERSON_BUNDLE_MAX_POSTS,
  PersonBundleClient,
  applyOwnPersonBundle,
  buildPersonBundleSignInput,
  bundleLikesView,
  bundlePostFromWire,
  bundleProfileUpdate,
  bundleToFreenetPosts,
  canonicalBundleLikeIds,
  encodePersonBundleState,
  fetchOwnPersonBundleWith,
  isPersonBundleSnapshotEmpty,
  mergeOwnSignedPosts,
  mergePersonBundleSnapshot,
  nextBundleVersion,
  parsePersonBundle,
  parsePersonBundleState,
  parsePersonBundleStateBytes,
  publishOwnPersonBundleWith,
  type PersonBundleLocalSnapshot,
  type PersonBundleApplyDeps,
  type PersonBundlePublishDeps,
  type PersonBundleSignInput,
  type PersonBundleState,
} from '@/features/timeline/person-bundle';
import type { FreenetProfileConnection } from '@/features/timeline/freenet-profile';
import {
  hasAppliedBundleProfile,
  noteBundleProfileApplied,
} from '@/features/timeline/freenet-profile-runtime';
import type { FreenetPost } from '@/features/timeline/freenet-timeline';
import {
  noteOwnLikedPostIds,
  resolveLastKnownOwnLikedPostIds,
} from '@/features/timeline/person-bundle-runtime';

const AUTHOR = '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';
const INSTANCE = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
const POST_ID_A = 'a'.repeat(64);
const POST_ID_B = 'b'.repeat(64);
const PUBKEY = 'aa'.repeat(38);
const SIG = 'bb'.repeat(70);

function post(id: string, overrides: Partial<FreenetPost> = {}): FreenetPost {
  return {
    id,
    author: AUTHOR,
    handle: '@yosia',
    message: 'hello box',
    created_at: 1_730_000_000_000,
    parent: null,
    pubkey: PUBKEY,
    sig: SIG,
    ...overrides,
  };
}

function bundle(overrides: Partial<PersonBundleState> = {}): PersonBundleState {
  return {
    bundle_version: 3,
    updated_at: 1_730_000_000_000,
    handle: '@yosia',
    discord_id: '80351110224678912',
    identity_backup: null,
    profile: {
      display_name: 'Yosia',
      bio: 'learning Japanese',
      avatar: null,
      avatar_mime: '',
    },
    likes: { liked_post_ids: [POST_ID_A] },
    posts: [
      {
        id: POST_ID_A,
        author: AUTHOR,
        handle: '@yosia',
        message: 'hello box',
        created_at: 1_730_000_000_000,
        parent: null,
        pubkey: PUBKEY,
        sig: SIG,
      },
    ],
    pubkey: PUBKEY,
    sig: SIG,
    ...overrides,
  };
}

function encodeText(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

const AVATAR_B64 = 'aGVsbG8=';

/* ------------------------------------------------------------------------ */
/* Parse / encode                                                           */
/* ------------------------------------------------------------------------ */

describe('parsePersonBundle', () => {
  it('accepts a well-formed bundle and round-trips through wire bytes', () => {
    const parsed = parsePersonBundle(bundle());
    expect(parsed).not.toBeNull();
    expect(parsed?.bundle_version).toBe(3);
    expect(parsed?.likes.liked_post_ids).toEqual([POST_ID_A]);
    expect(parsed?.posts).toHaveLength(1);

    const bytes = encodePersonBundleState(parsed as PersonBundleState);
    const decoded = parsePersonBundleStateBytes(bytes);
    expect(decoded).toEqual(parsed);
  });

  it('accepts the automatic profile ID as the bundle handle', () => {
    const parsed = parsePersonBundle(bundle({ handle: '20261226.000123' }));
    expect(parsed?.handle).toBe('20261226.000123');
  });

  it('treats empty bytes and literal null as unpublished', () => {
    expect(parsePersonBundleStateBytes([])).toBeNull();
    expect(parsePersonBundleStateBytes(null)).toBeNull();
    expect(parsePersonBundleStateBytes(encodeText(null))).toBeNull();
  });
  it('keeps unpublished and invalid state apart', () => {
    expect(parsePersonBundleState([])).toEqual({ kind: 'unpublished' });
    expect(parsePersonBundleState(null)).toEqual({ kind: 'unpublished' });
    expect(parsePersonBundleState(encodeText(null))).toEqual({ kind: 'unpublished' });
    expect(parsePersonBundleState(encodeText({ bad: true }))).toEqual({ kind: 'invalid' });
    expect(parsePersonBundleState(encodeText(bundle()))).toEqual({
      kind: 'published',
      bundle: bundle(),
    });
  });

  it('drops a bundle with missing, malformed or over-cap fields', () => {
    expect(parsePersonBundle(null)).toBeNull();
    expect(parsePersonBundle('nope')).toBeNull();
    expect(parsePersonBundle(bundle({ bundle_version: 0 }))).toBeNull();
    expect(parsePersonBundle(bundle({ handle: '' }))).toBeNull();
    expect(parsePersonBundle(bundle({ discord_id: '9'.repeat(33) }))).toBeNull();
    expect(parsePersonBundle(bundle({ pubkey: 'zz' }))).toBeNull();
    expect(parsePersonBundle(bundle({ sig: '' }))).toBeNull();
    // likes must be canonical (64 lowercase hex), sorted and unique
    expect(
      parsePersonBundle({ ...bundle(), likes: { liked_post_ids: [POST_ID_B, POST_ID_A] } }),
    ).toBeNull();
    expect(
      parsePersonBundle({ ...bundle(), likes: { liked_post_ids: [POST_ID_A, POST_ID_A] } }),
    ).toBeNull();
    expect(
      parsePersonBundle({ ...bundle(), likes: { liked_post_ids: ['not-hex'] } }),
    ).toBeNull();
    // duplicate post ids
    const p = bundle().posts[0] as PersonBundleState['posts'][number];
    expect(parsePersonBundle(bundle({ posts: [p, p] }))).toBeNull();
    // parent self-reference
    expect(
      parsePersonBundle(
        bundle({ posts: [{ ...p, parent: POST_ID_A }] }),
      ),
    ).toBeNull();
  });

  it('enforces avatar / avatar_mime agreement and the allowlist', () => {
    expect(
      parsePersonBundle(
        bundle({ profile: { display_name: 'Y', bio: '', avatar: AVATAR_B64, avatar_mime: '' } }),
      ),
    ).toBeNull();
    expect(
      parsePersonBundle(
        bundle({
          profile: {
            display_name: 'Y',
            bio: '',
            avatar: AVATAR_B64,
            avatar_mime: 'image/svg+xml',
          },
        }),
      ),
    ).toBeNull();
    expect(
      parsePersonBundle(
        bundle({
          profile: {
            display_name: 'Y',
            bio: '',
            avatar: AVATAR_B64,
            avatar_mime: 'image/webp',
          },
        }),
      ),
    ).not.toBeNull();
  });

  it('rejects non-integer updated_at / created_at (contract u64 fields)', () => {
    expect(parsePersonBundle(bundle({ updated_at: 1.5 }))).toBeNull();
    const p = bundle().posts[0] as PersonBundleState['posts'][number];
    expect(parsePersonBundle(bundle({ posts: [{ ...p, created_at: 1.5 }] }))).toBeNull();
  });

  it('enforces the post cap', () => {
    const posts = Array.from({ length: PERSON_BUNDLE_MAX_POSTS + 1 }, (_, i) => ({
      ...(bundle().posts[0] as PersonBundleState['posts'][number]),
      id: i.toString(16).padStart(64, '0'),
    }));
    expect(parsePersonBundle(bundle({ posts }))).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Version rule + sign input                                                */
/* ------------------------------------------------------------------------ */

describe('nextBundleVersion', () => {
  it('is max(contract, local) + 1', () => {
    expect(nextBundleVersion(null, null)).toBe(1);
    expect(nextBundleVersion(3, null)).toBe(4);
    expect(nextBundleVersion(null, 5)).toBe(6);
    expect(nextBundleVersion(3, 5)).toBe(6);
    expect(nextBundleVersion(7, 2)).toBe(8);
  });
});

describe('buildPersonBundleSignInput', () => {
  function snapshot(overrides: Partial<PersonBundleLocalSnapshot> = {}): PersonBundleLocalSnapshot {
    return {
      handle: '@yosia',
      discordId: '80351110224678912',
      identityBackup: null,
      profile: {
        displayName: 'Yosia',
        bio: 'learning Japanese',
        avatar: null,
        avatarMime: '',
      },
      likedPostIds: [POST_ID_B, POST_ID_A, POST_ID_A, 'not-canonical'],
      posts: [post(POST_ID_A), post(POST_ID_B, { created_at: 1_730_000_000_001 })],
      ...overrides,
    };
  }

  it('matches the freenet_person_sign_bundle parameter names and contract fields', () => {
    const input = buildPersonBundleSignInput(snapshot(), 4, 1_730_000_000_999);
    // Tauri converts the Rust snake_case command params to camelCase JS keys.
    expect(Object.keys(input).sort()).toEqual(
      [
        'bundleVersion',
        'discordId',
        'handle',
        'identityBackup',
        'likes',
        'posts',
        'profile',
        'updatedAt',
      ].sort(),
    );
    expect(input.bundleVersion).toBe(4);
    expect(input.updatedAt).toBe(1_730_000_000_999);
    expect(input.discordId).toBe('80351110224678912');
    expect(input.identityBackup).toBeNull();
    // Nested contract structs keep their serde snake_case fields.
    expect(input.profile).toEqual({
      display_name: 'Yosia',
      bio: 'learning Japanese',
      avatar: null,
      avatar_mime: '',
    });
    expect(input.likes).toEqual({ liked_post_ids: [POST_ID_A, POST_ID_B] });
    // Newest first, unique.
    expect(input.posts.map((item) => item.id)).toEqual([POST_ID_B, POST_ID_A]);
    expect(input.posts[0]).toEqual({
      id: POST_ID_B,
      author: AUTHOR,
      handle: '@yosia',
      message: 'hello box',
      created_at: 1_730_000_000_001,
      parent: null,
      pubkey: PUBKEY,
      sig: SIG,
    });
  });

  it('clips display name and bio to the contract caps', () => {
    const input = buildPersonBundleSignInput(
      snapshot({
        profile: {
          displayName: 'x'.repeat(100),
          bio: 'y'.repeat(500),
          avatar: AVATAR_B64,
          avatarMime: 'image/webp',
        },
      }),
      1,
      1,
    );
    expect(new TextEncoder().encode(input.profile.display_name).length).toBe(64);
    expect(new TextEncoder().encode(input.profile.bio).length).toBe(360);
    expect(input.profile.avatar).toBe(AVATAR_B64);
    expect(input.profile.avatar_mime).toBe('image/webp');
  });

  it('rounds every field to the contract caps so the box never fails to sign', () => {
    const input = buildPersonBundleSignInput(
      snapshot({
        handle: '@' + 'h'.repeat(80),
        discordId: '9'.repeat(40),
        identityBackup: 'a'.repeat(9000),
        profile: {
          displayName: 'Yosia',
          bio: 'bio',
          avatar: AVATAR_B64,
          avatarMime: 'image/svg+xml',
        },
        posts: [
          post(POST_ID_A),
          post(POST_ID_B, { parent: POST_ID_B }), // self-parent: dropped
          post('c'.repeat(64), { sig: 'not-hex' }), // malformed sig: dropped
        ],
      }),
      1,
      1,
    );
    expect(new TextEncoder().encode(input.handle).length).toBe(64);
    expect(input.discordId.length).toBe(32);
    expect(input.identityBackup).toBeNull();
    // A disallowed MIME drops the avatar instead of the whole box.
    expect(input.profile.avatar).toBeNull();
    expect(input.profile.avatar_mime).toBe('');
    expect(input.posts.map((item) => item.id)).toEqual([POST_ID_A]);
    expect(bundlePostFromWire(post(POST_ID_A, { message: '   ' }))).toBeNull();
  });

  it('caps like ids and posts', () => {
    const liked = Array.from({ length: 250 }, (_, i) =>
      i.toString(16).padStart(64, '0'),
    );
    const posts = Array.from({ length: 250 }, (_, i) =>
      post(i.toString(16).padStart(64, '0'), { created_at: 1_730_000_000_000 + i }),
    );
    const input = buildPersonBundleSignInput(snapshot({ likedPostIds: liked, posts }), 1, 1);
    expect(input.likes.liked_post_ids).toHaveLength(200);
    expect(input.posts).toHaveLength(PERSON_BUNDLE_MAX_POSTS);
    expect(input.posts[0]?.created_at).toBe(1_730_000_000_000 + 249);
    expect(canonicalBundleLikeIds(['nope', POST_ID_A])).toEqual([POST_ID_A]);
  });
});

/* ------------------------------------------------------------------------ */
/* Bundle → local projections                                               */
/* ------------------------------------------------------------------------ */

function applyDeps(overrides: Partial<PersonBundleApplyDeps> = {}) {
  const profiles: Array<Record<string, unknown>> = [];
  const handles: Array<[string, string]> = [];
  const events: string[] = [];
  const recorded: number[] = [];
  const deps: PersonBundleApplyDeps = {
    hasUnpublishedLocalEdits: () => false,
    localAvatarEditedAt: () => 0,
    shouldResetAvatar: () => true,
    bundledAvatar: () => '/avatars/1.webp',
    isStaleBundle: () => false,
    applyProfile: (update) => profiles.push(update),
    updatePinnedHandle: (id, handle) => handles.push([id, handle]),
    recordAppliedBundle: (appliedBundle) => recorded.push(appliedBundle.bundle_version),
    trace: (event) => events.push(event),
    ...overrides,
  };
  return { deps, profiles, handles, events, recorded };
}

describe('applyOwnPersonBundle (GET → reflect)', () => {
  it('applies profile, pins handle, reflects likes and posts', () => {
    const { deps, profiles, handles, events, recorded } = applyDeps();
    const applied = applyOwnPersonBundle(bundle(), AUTHOR, deps);
    expect(applied.appliedProfile).toBe(true);
    expect(profiles).toEqual([
      {
        name: 'Yosia',
        username: 'yosia',
        bio: 'learning Japanese',
        // The box shares no avatar and the local picture is not newer.
        avatar: '/avatars/1.webp',
      },
    ]);
    expect(handles).toEqual([[AUTHOR, '@yosia']]);
    expect(recorded).toEqual([3]);
    // Reflection-only: no pubkey/sig (it is NOT a v3 LikeSet).
    expect(applied.stale).toBe(false);
    expect(applied.likes).toEqual({
      author: AUTHOR,
      liked_post_ids: [POST_ID_A],
      updated_at: 1_730_000_000_000,
      bundle_version: 3,
    });
    expect(applied.likes !== null && 'sig' in applied.likes).toBe(false);
    expect(applied.likes !== null && 'pubkey' in applied.likes).toBe(false);
    expect(applied.posts).toEqual(bundleToFreenetPosts(bundle()));
    expect(events).toContain('person_bundle_profile_applied');
  });

  it('includes the shared avatar as a data URL when present and fresh', () => {
    const withAvatar = bundle({
      profile: {
        display_name: 'Yosia',
        bio: '',
        avatar: AVATAR_B64,
        avatar_mime: 'image/webp',
      },
    });
    expect(
      bundleProfileUpdate(withAvatar, {
        localAvatarEditedAt: () => 0,
        shouldResetAvatar: () => true,
        bundledAvatar: () => '/avatars/1.webp',
      }),
    ).toEqual({
      name: 'Yosia',
      username: 'yosia',
      bio: '',
      avatar: `data:image/webp;base64,${AVATAR_B64}`,
    });
    expect(bundleLikesView(bundle(), AUTHOR).author).toBe(AUTHOR);
  });

  it('does not roll back a newer local avatar edit (shared freshness guard)', () => {
    const withAvatar = bundle({
      updated_at: 1_000,
      profile: {
        display_name: 'Yosia',
        bio: '',
        avatar: AVATAR_B64,
        avatar_mime: 'image/webp',
      },
    });
    const older = bundleProfileUpdate(withAvatar, {
      localAvatarEditedAt: () => 2_000,
      shouldResetAvatar: () => true,
      bundledAvatar: () => '/avatars/1.webp',
    });
    expect(older).not.toBeNull();
    expect(older?.avatar).toBeUndefined();

    // The box shares no avatar: reset to bundled only when allowed.
    const noAvatar = bundle({ updated_at: 3_000 });
    expect(
      bundleProfileUpdate(noAvatar, {
        localAvatarEditedAt: () => 2_000,
        shouldResetAvatar: () => true,
        bundledAvatar: () => '/avatars/1.webp',
      })?.avatar,
    ).toBe('/avatars/1.webp');
    expect(
      bundleProfileUpdate(noAvatar, {
        localAvatarEditedAt: () => 2_000,
        shouldResetAvatar: () => false,
        bundledAvatar: () => '/avatars/1.webp',
      })?.avatar,
    ).toBeUndefined();
  });

  it('never saves a placeholder display name (falls back to the username)', () => {
    const placeholder = bundle({
      profile: {
        display_name: 'Kitsune-A9K2',
        bio: '',
        avatar: null,
        avatar_mime: '',
      },
    });
    const update = bundleProfileUpdate(placeholder, {
      localAvatarEditedAt: () => 0,
      shouldResetAvatar: () => true,
      bundledAvatar: () => '/avatars/1.webp',
    });
    expect(update?.name).toBe('yosia');
    expect(update?.username).toBe('yosia');
  });

  it('skips EVERYTHING for a stale bundle (profile, pin, likes, posts)', () => {
    const { deps, profiles, handles, recorded, events } = applyDeps({
      isStaleBundle: () => true,
    });
    const applied = applyOwnPersonBundle(bundle(), AUTHOR, deps);
    expect(applied.appliedProfile).toBe(false);
    expect(applied.stale).toBe(true);
    expect(applied.likes).toBeNull();
    expect(applied.posts).toEqual([]);
    expect(profiles).toEqual([]);
    expect(handles).toEqual([]);
    expect(recorded).toEqual([]);
    expect(events).toContain('person_bundle_skipped_stale');
  });

  it('keeps unpublished local edits and still reflects likes/posts', () => {
    const { deps, profiles, events } = applyDeps({
      hasUnpublishedLocalEdits: () => true,
    });
    const applied = applyOwnPersonBundle(bundle(), AUTHOR, deps);
    expect(profiles).toEqual([]);
    expect(applied.appliedProfile).toBe(false);
    expect(events).toContain('person_bundle_profile_skipped_unpublished');
    expect(applied.stale).toBe(false);
    expect(applied.likes?.liked_post_ids).toEqual([POST_ID_A]);
    expect(applied.posts).toHaveLength(1);
  });
});

describe('mergeOwnSignedPosts', () => {
  it('dedupes by id, keeps newest first and caps at MAX_POSTS', () => {
    const merged = mergeOwnSignedPosts(
      [post(POST_ID_A, { created_at: 10 }), post('not-canonical')],
      [post(POST_ID_A, { created_at: 10, message: 'updated' }), post(POST_ID_B, { created_at: 20 })],
    );
    expect(merged.map((item) => item.id)).toEqual([POST_ID_B, POST_ID_A]);
    expect(merged[1]?.message).toBe('updated');

    const many = Array.from({ length: 260 }, (_, i) =>
      post(i.toString(16).padStart(64, '0'), { created_at: i }),
    );
    expect(mergeOwnSignedPosts([], many)).toHaveLength(PERSON_BUNDLE_MAX_POSTS);
  });
});

/* ------------------------------------------------------------------------ */
/* Flows                                                                    */
/* ------------------------------------------------------------------------ */

describe('fetchOwnPersonBundleWith', () => {
  const status = { unlocked: true, authorId: AUTHOR };

  it('returns the verified bundle and records the contract version', async () => {
    const versions: Array<[string, number]> = [];
    const result = await fetchOwnPersonBundleWith({
      fetchStatus: async () => status,
      instanceIdFor: async () => INSTANCE,
      getState: async () => ({ ok: true, state: encodeText(bundle()) }),
      recordVersion: (id, version) => versions.push([id, version]),
      trace: () => undefined,
    });
    expect(result.authorId).toBe(AUTHOR);
    expect(result.instanceId).toBe(INSTANCE);
    expect(result.bundle?.bundle_version).toBe(3);
    expect(versions).toEqual([[INSTANCE, 3]]);
  });

  it('returns a missing bundle for literal null state bytes without tracing invalid', async () => {
    const events: string[] = [];
    const result = await fetchOwnPersonBundleWith({
      fetchStatus: async () => status,
      instanceIdFor: async () => INSTANCE,
      getState: async () => ({ ok: true, state: encodeText(null) }),
      recordVersion: () => {
        throw new Error('unpublished state must not record a version');
      },
      trace: (event) => events.push(event),
    });
    expect(result.authorId).toBe(AUTHOR);
    expect(result.instanceId).toBe(INSTANCE);
    expect(result.bundle).toBeNull();
    expect(events).toEqual([]);
  });

  it('returns null for unpublished, invalid, failed or locked reads', async () => {
    const base = {
      fetchStatus: async () => status,
      instanceIdFor: async () => INSTANCE,
      getState: async () => ({ ok: true, state: null }),
      recordVersion: () => undefined,
      trace: () => undefined,
    };
    expect(
      (await fetchOwnPersonBundleWith({ ...base, getState: async () => ({ ok: true, state: null }) }))
        .bundle,
    ).toBeNull();
    expect(
      (
        await fetchOwnPersonBundleWith({
          ...base,
          getState: async () => ({ ok: true, state: encodeText({ bad: true }) }),
        })
      ).bundle,
    ).toBeNull();
    expect(
      (await fetchOwnPersonBundleWith({ ...base, getState: async () => ({ ok: false }) })).bundle,
    ).toBeNull();
    expect(
      (
        await fetchOwnPersonBundleWith({
          ...base,
          fetchStatus: async () => ({ unlocked: false, authorId: AUTHOR }),
          getState: async () => ({ ok: true, state: encodeText(bundle()) }),
        })
      ).bundle,
    ).toBeNull();
    expect(
      (await fetchOwnPersonBundleWith({ ...base, fetchStatus: async () => null })).bundle,
    ).toBeNull();
  });
});

describe('publishOwnPersonBundleWith', () => {
  const status = { unlocked: true, authorId: AUTHOR };

  function snapshot(): PersonBundleLocalSnapshot {
    return {
      handle: '@yosia',
      discordId: '80351110224678912',
      identityBackup: null,
      profile: { displayName: 'Yosia', bio: 'bio', avatar: null, avatarMime: '' },
      likedPostIds: [POST_ID_A],
      posts: [post(POST_ID_A)],
    };
  }

  function deps(overrides: Partial<PersonBundlePublishDeps> = {}) {
    const signedInputs: PersonBundleSignInput[] = [];
    const publishedPayloads: Array<[string, string]> = [];
    const recorded: Array<[string, number]> = [];
    const publishedRecords: Array<[string, number, number]> = [];
    const events: string[] = [];
    const value: PersonBundlePublishDeps = {
      fetchStatus: async () => status,
      instanceIdFor: async () => INSTANCE,
      getState: async () => ({ ok: true, state: null }),
      publishState: async (instanceId, payload) => {
        publishedPayloads.push([instanceId, payload]);
        return true;
      },
      signBundle: async (input) => {
        signedInputs.push(input);
        return {
          bundle_version: input.bundleVersion,
          updated_at: input.updatedAt,
          handle: input.handle,
          discord_id: input.discordId,
          identity_backup: input.identityBackup,
          profile: input.profile,
          likes: input.likes,
          posts: input.posts,
          pubkey: PUBKEY,
          sig: SIG,
        };
      },
      collect: async () => snapshot(),
      localVersion: () => null,
      recordVersion: (id, version) => recorded.push([id, version]),
      recordPublished: (id, version, updatedAt) =>
        publishedRecords.push([id, version, updatedAt]),
      trace: (event) => events.push(event),
      now: () => 1_730_000_000_500,
      ...overrides,
    };
    return { value, signedInputs, publishedPayloads, recorded, publishedRecords, events };
  }

  it('signs the whole box at version 1 when unpublished and publishes it', async () => {
    const { value, signedInputs, publishedPayloads, recorded, publishedRecords, events } = deps();
    expect(await publishOwnPersonBundleWith(value)).toBe('published');
    expect(signedInputs).toHaveLength(1);
    const input = signedInputs[0] as PersonBundleSignInput;
    expect(input.bundleVersion).toBe(1);
    expect(input.updatedAt).toBe(1_730_000_000_500);
    expect(input.handle).toBe('@yosia');
    expect(input.profile.display_name).toBe('Yosia');
    expect(input.likes.liked_post_ids).toEqual([POST_ID_A]);
    expect(publishedPayloads).toHaveLength(1);
    expect(publishedPayloads[0]?.[0]).toBe(INSTANCE);
    expect(parsePersonBundleStateBytes(encodeText(JSON.parse(publishedPayloads[0]?.[1] ?? 'null')))?.bundle_version).toBe(1);
    expect(recorded).toEqual([[INSTANCE, 1]]);
    // The published box is recorded so a later GET of an older box cannot roll back.
    expect(publishedRecords).toEqual([[INSTANCE, 1, 1_730_000_000_500]]);
    expect(events).toContain('person_bundle_publish');
  });

  it('signs version 1 on the first publish when the contract returns literal null bytes', async () => {
    const { value, signedInputs, publishedPayloads, recorded, events } = deps({
      getState: async () => ({ ok: true, state: encodeText(null) }),
    });
    expect(await publishOwnPersonBundleWith(value)).toBe('published');
    expect(signedInputs[0]?.bundleVersion).toBe(1);
    expect(publishedPayloads).toHaveLength(1);
    expect(recorded).toEqual([[INSTANCE, 1]]);
    expect(events).not.toContain('person_bundle_publish_invalid_state');
    expect(events).toContain('person_bundle_publish');
  });

  it('uses max(contract, local) + 1', async () => {
    const { value, signedInputs } = deps({
      getState: async () => ({ ok: true, state: encodeText(bundle({ bundle_version: 5 })) }),
      localVersion: () => 2,
    });
    expect(await publishOwnPersonBundleWith(value)).toBe('published');
    expect(signedInputs[0]?.bundleVersion).toBe(6);

    const localWins = deps({
      getState: async () => ({ ok: true, state: null }),
      localVersion: () => 9,
    });
    expect(await publishOwnPersonBundleWith(localWins.value)).toBe('published');
    expect(localWins.signedInputs[0]?.bundleVersion).toBe(10);
  });

  it('abandons the publish when the GET fails or the contract state is invalid', async () => {
    const failedGet = deps({ getState: async () => ({ ok: false }) });
    expect(await publishOwnPersonBundleWith(failedGet.value)).toBe('state-unavailable');
    expect(failedGet.signedInputs).toHaveLength(0);
    expect(failedGet.publishedPayloads).toHaveLength(0);
    expect(failedGet.events).toContain('person_bundle_publish_get_failed');

    const invalidState = deps({
      getState: async () => ({ ok: true, state: encodeText({ nonsense: true }) }),
    });
    expect(await publishOwnPersonBundleWith(invalidState.value)).toBe('state-unavailable');
    expect(invalidState.signedInputs).toHaveLength(0);
  });

  it('skips silently without an unlocked identity or contract id', async () => {
    expect(
      await publishOwnPersonBundleWith(deps({ fetchStatus: async () => null }).value),
    ).toBe('skipped-no-identity');
    expect(
      await publishOwnPersonBundleWith(
        deps({ fetchStatus: async () => ({ unlocked: false, authorId: AUTHOR }) }).value,
      ),
    ).toBe('skipped-locked');
    expect(
      await publishOwnPersonBundleWith(deps({ instanceIdFor: async () => null }).value),
    ).toBe('skipped-no-contract');
  });

  it('is fail-soft when sign or publish throws', async () => {
    const sign = deps({ signBundle: async () => null });
    expect(await publishOwnPersonBundleWith(sign.value)).toBe('sign-failed');
    expect(sign.publishedPayloads).toHaveLength(0);

    const signThrows = deps({
      signBundle: async () => {
        throw new Error('locked');
      },
    });
    expect(await publishOwnPersonBundleWith(signThrows.value)).toBe('sign-failed');

    const publishThrows = deps({
      publishState: async () => {
        throw new Error('node rejected');
      },
    });
    expect(await publishOwnPersonBundleWith(publishThrows.value)).toBe('publish-failed');
    expect(publishThrows.recorded).toEqual([]);

    const collectThrows = deps({
      collect: async () => {
        throw new Error('storage broken');
      },
    });
    expect(await publishOwnPersonBundleWith(collectThrows.value)).toBe('state-unavailable');
  });

  it('merges the current box so another device posts, likes and backup survive', async () => {
    const BACKUP = 'aGVsbG8=';
    const OTHER_POST_ID = 'c'.repeat(64);
    const currentBox = bundle({
      bundle_version: 7,
      identity_backup: BACKUP,
      likes: { liked_post_ids: [POST_ID_A, POST_ID_B] },
      posts: [
        bundle().posts[0] as PersonBundleState['posts'][number],
        {
          ...(bundle().posts[0] as PersonBundleState['posts'][number]),
          id: OTHER_POST_ID,
          message: 'from the other device',
          created_at: 1_730_000_000_002,
        },
      ],
    });
    const { value, signedInputs, publishedPayloads } = deps({
      getState: async () => ({ ok: true, state: encodeText(currentBox) }),
      // Partial local snapshot: no posts/likes/backup, empty handle/discord/bio.
      collect: async () => ({
        handle: '',
        discordId: '',
        identityBackup: null,
        profile: { displayName: 'Yosia', bio: '', avatar: null, avatarMime: '' },
        likedPostIds: [],
        posts: [],
      }),
    });
    expect(await publishOwnPersonBundleWith(value)).toBe('published');
    const input = signedInputs[0] as PersonBundleSignInput;
    expect(input.bundleVersion).toBe(8);
    expect(input.posts.map((item) => item.id)).toEqual([OTHER_POST_ID, POST_ID_A]);
    expect(input.likes.liked_post_ids).toEqual([POST_ID_A, POST_ID_B]);
    expect(input.identityBackup).toBe(BACKUP);
    expect(input.handle).toBe('@yosia');
    expect(input.discordId).toBe('80351110224678912');
    expect(input.profile.bio).toBe('learning Japanese');
    expect(publishedPayloads).toHaveLength(1);
  });

  it('skips publishing when the local snapshot is empty (never overwrites the box)', async () => {
    const currentBox = bundle({ bundle_version: 4 });
    const emptySnapshot: PersonBundleLocalSnapshot = {
      handle: '',
      discordId: '',
      identityBackup: null,
      profile: { displayName: ' ', bio: '', avatar: null, avatarMime: '' },
      likedPostIds: [],
      posts: [],
    };
    expect(isPersonBundleSnapshotEmpty(emptySnapshot)).toBe(true);
    expect(mergePersonBundleSnapshot(emptySnapshot, currentBox).posts).toHaveLength(1);
    const { value, signedInputs, publishedPayloads, events } = deps({
      getState: async () => ({ ok: true, state: encodeText(currentBox) }),
      collect: async () => emptySnapshot,
    });
    expect(await publishOwnPersonBundleWith(value)).toBe('skipped-empty');
    expect(signedInputs).toHaveLength(0);
    expect(publishedPayloads).toHaveLength(0);
    expect(events).toContain('person_bundle_publish_skipped_empty');
  });
});

describe('own likes identity memory', () => {
  const AUTHOR_B = '3cOo8C6lKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';

  it('discards the previous identity liked ids after an identity switch', () => {
    noteOwnLikedPostIds([POST_ID_A], AUTHOR);
    expect(resolveLastKnownOwnLikedPostIds(AUTHOR)).toEqual([POST_ID_A]);
    // Identity switched: the old identity's likes must not leak into the new box.
    expect(resolveLastKnownOwnLikedPostIds(AUTHOR_B)).toBeNull();
    // The discarded value is gone for the old identity too.
    expect(resolveLastKnownOwnLikedPostIds(AUTHOR)).toBeNull();
  });

  it('binds an unbound report to the first identity that asks for it, then isolates it', () => {
    noteOwnLikedPostIds([POST_ID_B]);
    expect(resolveLastKnownOwnLikedPostIds(AUTHOR_B)).toEqual([POST_ID_B]);
    expect(resolveLastKnownOwnLikedPostIds(AUTHOR)).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

describe('PersonBundleClient', () => {
  let clients: PersonBundleClient[] = [];

  afterEach(() => {
    for (const client of clients) client.disconnect();
    clients = [];
  });

  function build(state: unknown) {
    const sockets: Array<{ getCalls: string[]; updateCalls: number; closed: boolean }> = [];
    const client = new PersonBundleClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: ((_url: string, handler: { onOpen: () => void }) => {
        const socket = { getCalls: [] as string[], updateCalls: 0, closed: false };
        sockets.push(socket);
        handler.onOpen();
        return {
          get: async () => {
            socket.getCalls.push('get');
            return { state: state === undefined ? null : encodeText(state) };
          },
          update: async () => {
            socket.updateCalls += 1;
            return { summary: [] };
          },
          disconnect: async () => {
            socket.closed = true;
          },
        } as unknown as FreenetProfileConnection;
      }) as never,
    });
    clients.push(client);
    return { client, sockets };
  }

  it('reads and publishes the bundle through the contract instance id', async () => {
    const { client, sockets } = build(bundle());
    const read = await client.getBundle(INSTANCE);
    expect(read?.bundle_version).toBe(3);
    expect(read?.profile.display_name).toBe('Yosia');
    expect(await client.publishBundle(INSTANCE, bundle({ bundle_version: 4 }))).toBe(true);
    expect(sockets[0]?.updateCalls).toBe(1);
  });

  it('reports literal null bytes as an unpublished read and null bundle', async () => {
    const literalNull = build(null);
    expect(await literalNull.client.getBundle(INSTANCE)).toBeNull();
    expect(await literalNull.client.getBundleState(INSTANCE)).toEqual({
      ok: true,
      state: encodeText(null),
    });
  });

  it('reports an unpublished instance as null and a publish failure as false', async () => {
    const unpublished = build(undefined);
    expect(await unpublished.client.getBundle(INSTANCE)).toBeNull();
    const state = await unpublished.client.getBundleState(INSTANCE);
    expect(state).toEqual({ ok: true, state: null });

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
    const failing = new PersonBundleClient({ createConnection: factory as never });
    clients.push(failing);
    expect(await failing.publishBundle(INSTANCE, bundle())).toBe(false);
    expect(await failing.publishState(INSTANCE, '{}')).toBe(false);
  });

  it('reports an unreachable node as ok:false instead of throwing', async () => {
    const factory = () => {
      throw new Error('connection refused');
    };
    const client = new PersonBundleClient({ createConnection: factory as never });
    clients.push(client);
    expect(await client.getBundleState(INSTANCE)).toEqual({ ok: false });
    expect(await client.getBundle(INSTANCE)).toBeNull();
    expect(await client.publishBundle(INSTANCE, bundle())).toBe(false);
  });
});

describe('bundle-applied skip (profile hydration)', () => {
  it('is bound to the author id, so another identity restored in the same session is not skipped', () => {
    expect(hasAppliedBundleProfile(AUTHOR)).toBe(false);
    noteBundleProfileApplied(AUTHOR);
    expect(hasAppliedBundleProfile(AUTHOR)).toBe(true);
    expect(hasAppliedBundleProfile('another-author')).toBe(false);
    expect(hasAppliedBundleProfile(null)).toBe(false);
  });
});
