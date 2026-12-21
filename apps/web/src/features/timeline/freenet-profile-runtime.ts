/**
 * Freenet profiles — runtime wiring (IPC + SQLite + the WS client).
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.5.
 *
 * `freenet-profile.ts` holds the pure rules (parsing, display fallback, cache
 * freshness, the publish order) and this module is the thin glue that supplies
 * them with the real ports:
 *
 * - instance ids come from Rust (`freenet_profile_contract_id`) because the
 *   derivation needs blake3 over the embedded WASM's code hash;
 * - the signed state comes from Rust (`freenet_profile_publish`) — JS never
 *   builds a payload;
 * - the UPDATE is sent here, over the same WebSocket transport the reader uses
 *   (one WS client implementation in the app);
 * - the cache is `freenet_profiles` in the embedded SQLite database.
 *
 * Everything is best effort: no node, a locked identity or an unreachable peer
 * leaves the feed showing the signed `handle`, with a trace entry and no toast.
 * ---------------------------------------------------------------------------
 */

import {
  dbGetFreenetProfiles,
  dbUpsertFreenetProfile,
  isTauri,
} from '@/features/player/tauri-bridge';
import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import { fetchFreenetIdentityStatus, identityRuntimeAvailable } from './freenet-identity';
import { resolveIdentityHandle } from './freenet-identity-handle';
import { deriveHandle } from './timeline-store';
import {
  FreenetProfileClient,
  chooseNewerProfile,
  parseFreenetProfile,
  profileDisplayFrom,
  publishOwnProfile,
  shouldFetchProfile,
  type CachedFreenetProfile,
  type FreenetProfile,
  type ProfileDisplay,
  type PublishOwnProfileOutcome,
} from './freenet-profile';

/** One client for the whole session (it reconnects on demand). */
let client: FreenetProfileClient | null = null;

function profileClient(): FreenetProfileClient {
  if (client === null) client = new FreenetProfileClient();
  return client;
}

/**
 * Whether profiles can be resolved at all in this runtime.
 *
 * Both halves need the desktop runtime: the instance id comes from a Rust
 * command (JS has no blake3) and the cache is SQLite. The browser build shows
 * the signed `handle` for every author, which is the same fallback an unfetched
 * author gets.
 */
export function profileRuntimeAvailable(): boolean {
  return identityRuntimeAvailable();
}

/** `freenet_profile_contract_id` — the instance id for one author. */
export async function freenetProfileContractId(
  authorId: string,
): Promise<string | null> {
  if (!profileRuntimeAvailable() || authorId.length === 0) return null;
  try {
    const raw = await tracedInvoke('freenet_profile_contract_id', { authorId });
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** The cached rows for `authorIds`, keyed by author. */
async function readCachedProfiles(
  authorIds: readonly string[],
): Promise<Map<string, CachedFreenetProfile>> {
  const byAuthor = new Map<string, CachedFreenetProfile>();
  if (!isTauri() || authorIds.length === 0) return byAuthor;
  try {
    const rows = await dbGetFreenetProfiles([...authorIds]);
    for (const row of rows) {
      byAuthor.set(row.authorId, {
        authorId: row.authorId,
        version: row.version,
        handle: row.handle,
        displayName: row.displayName,
        fetchedAt: row.fetchedAt,
      });
    }
  } catch (error) {
    // An unavailable cache only costs a GET; the feed keeps its fallback. It is
    // traced because a REJECTED command (a missing ACL entry in the database
    // plugin) looks exactly like an empty cache, and silence there means the
    // version rule quietly degrades to "1" forever.
    trace('profile', 'freenet_profile_cache_read_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return byAuthor;
}

async function storeProfile(
  row: CachedFreenetProfile,
  profile: FreenetProfile,
): Promise<void> {
  if (!isTauri()) return;
  try {
    await dbUpsertFreenetProfile({
      authorId: row.authorId,
      version: profile.version,
      handle: profile.handle,
      displayName: profile.display_name,
      bio: profile.bio,
      avatarMime: profile.avatar_mime,
      avatarBase64: profile.avatar,
      fetchedAt: row.fetchedAt,
    });
  } catch (error) {
    // Best effort: a cache write failure must not affect what is displayed,
    // but it IS traced (a rejected command is otherwise indistinguishable from
    // a working write).
    trace('profile', 'freenet_profile_cache_write_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Resolve the display fields for a set of authors.
 *
 * Order (docs §10.5): cached rows are used immediately, only missing or stale
 * ones cost a GET, a GET never downgrades a newer cached version, and an author
 * with neither keeps whatever the caller passes to `postDisplay` (the signed
 * `handle`).
 */
export async function loadFeedProfiles(
  authorIds: readonly string[],
  now: number = Date.now(),
): Promise<Map<string, ProfileDisplay>> {
  const display = new Map<string, ProfileDisplay>();
  if (!profileRuntimeAvailable()) return display;
  const unique = [...new Set(authorIds.filter((id) => id.length > 0))];
  if (unique.length === 0) return display;

  const cached = await readCachedProfiles(unique);
  for (const [authorId, row] of cached) {
    display.set(authorId, { name: row.displayName, handle: row.handle });
  }

  for (const authorId of unique) {
    if (!shouldFetchProfile(cached.get(authorId), now)) continue;
    const instanceId = await freenetProfileContractId(authorId);
    if (instanceId === null) continue;
    const profile = await profileClient().getProfile(instanceId);
    if (profile === null) continue;
    const next = chooseNewerProfile(cached.get(authorId) ?? null, profile, authorId, now);
    if (next === null) continue;
    display.set(authorId, profileDisplayFrom(profile));
    void storeProfile(next, profile);
  }
  return display;
}

/** Read one profile's cached version, for the `version + 1` of a publish. */
async function cachedVersion(authorId: string): Promise<number | null> {
  const cached = await readCachedProfiles([authorId]);
  return cached.get(authorId)?.version ?? null;
}

/**
 * Sign and publish this device's profile after a local save.
 *
 * Called from the profile editor; returns the outcome so a caller (or a test)
 * can tell "published" from the silent skips. Never throws.
 */
export async function publishLocalProfileToFreenet(profile: {
  name: string;
  bio: string;
  avatar: string;
}): Promise<PublishOwnProfileOutcome> {
  return publishOwnProfile(
    {
      name: profile.name,
      bio: profile.bio,
      avatar: profile.avatar,
      handle: deriveHandle(profile.name),
    },
    {
      fetchStatus: fetchFreenetIdentityStatus,
      signProfile: async (input) => {
        try {
          // Traced: the profile fields are public by definition, and the trace
          // journal clips every string to 300 chars (so an 87 KB avatar base64
          // cannot bloat the log). The seed never leaves Rust.
          const raw = await tracedInvoke('freenet_profile_publish', input);
          return parseFreenetProfile(raw);
        } catch {
          return null;
        }
      },
      contractIdFor: freenetProfileContractId,
      readContractVersion: async (instanceId) => {
        // The contract is the authority on the next version; a cache that lost
        // its row must not pin this identity back to version 1.
        const current = await profileClient().getProfile(instanceId);
        return current?.version ?? null;
      },
      publish: (instanceId, signed) =>
        profileClient().publishProfile(instanceId, signed),
      cachedVersion,
      storeProfile: (row, signed) => storeProfile(row, signed),
      resolveHandle: resolveIdentityHandle,
      trace: (event, data) => trace('profile', event, data ?? {}),
    },
  );
}
