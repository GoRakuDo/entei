/**
 * Tests for the Freenet directory (案内板) resolver: localStorage cache/TTL,
 * directory state → timeline targets mapping, stale-cache fallback and the
 * pinned-constants fallback when the command is unavailable.
 */

import { describe, expect, it, jest } from 'bun:test';
import {
  FREENET_DIRECTORY_CACHE_TTL_MS,
  FREENET_DIRECTORY_STORAGE_KEY,
  fallbackTimelineTargets,
  isDirectoryCacheFresh,
  parseDirectoryReply,
  parseDirectoryState,
  readDirectoryCache,
  resolveTimelineTargets,
  writeDirectoryCache,
  type FreenetDirectoryReply,
  type FreenetDirectoryStorage,
  type FreenetDirectoryState,
} from '@/features/timeline/freenet-directory';
import { FREENET_TIMELINE_SHARD_IDS } from '@/features/timeline/timeline-shards';

function memoryStorage(): FreenetDirectoryStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function directoryState(over: Partial<FreenetDirectoryState> = {}): FreenetDirectoryState {
  return {
    schema_version: 1,
    version: 3,
    admins: ['63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr'],
    timeline: {
      default: 'DirDefault_____________________________',
      shards: ['DirShard0______________________________', 'DirShard1______________________________'],
      retired: ['OldContract_____________________________'],
    },
    presence: { code: 'PresenceCodeBase58______________________' },
    updated_at: 1_799_000_000_000,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

const NOW = 1_800_000_000_000;

describe('directory state parsing', () => {
  it('narrows a valid state and reply, and rejects unusable shapes', () => {
    const state = parseDirectoryState(directoryState());
    expect(state?.timeline.default).toBe('DirDefault_____________________________');
    expect(state?.timeline.shards).toHaveLength(2);
    expect(state?.presence.code).toBe('PresenceCodeBase58______________________');
    expect(parseDirectoryState(null)).toBeNull();
    expect(parseDirectoryState({ timeline: {} })).toBeNull();
    expect(parseDirectoryState({ timeline: { default: '' }, presence: { code: 'x' } })).toBeNull();
    // schema_version must be exactly 1 (unknown layouts are rejected).
    const { schema_version: _omit, ...withoutVersion } = directoryState();
    expect(parseDirectoryState(withoutVersion)).toBeNull();
    expect(parseDirectoryState(directoryState({ schema_version: 2 }))).toBeNull();
    expect(parseDirectoryState(directoryState({ schema_version: 1 }))).not.toBeNull();
    // Contract caps are fail-closed (never truncated): >8 admins, >64 shards.
    expect(
      parseDirectoryState(
        directoryState({ admins: Array.from({ length: 9 }, (_, i) => `admin-${i}`) }),
      ),
    ).toBeNull();
    expect(
      parseDirectoryState(
        directoryState({
          timeline: {
            default: 'dir',
            shards: Array.from({ length: 65 }, (_, i) => `shard-${i}`),
            retired: [],
          },
        }),
      ),
    ).toBeNull();
    expect(
      parseDirectoryState(
        directoryState({
          timeline: {
            default: 'dir',
            shards: [],
            retired: Array.from({ length: 65 }, (_, i) => `retired-${i}`),
          },
        }),
      ),
    ).toBeNull();

    const reply = parseDirectoryReply({
      contract_id: 'dir-contract',
      state: directoryState(),
    });
    expect(reply?.contract_id).toBe('dir-contract');
    expect(reply?.state).not.toBeNull();
    expect(parseDirectoryReply({ contract_id: 'dir-contract', state: null })).toEqual({
      contract_id: 'dir-contract',
      state: null,
    });
    expect(parseDirectoryReply({ state: null })).toBeNull();
  });

  it('reads and writes the localStorage cache fail-soft', () => {
    const storage = memoryStorage();
    expect(readDirectoryCache(storage)).toBeNull();
    writeDirectoryCache({ state: directoryState(), fetchedAt: NOW }, storage);
    expect(storage.data.has(FREENET_DIRECTORY_STORAGE_KEY)).toBe(true);
    const cached = readDirectoryCache(storage);
    expect(cached?.fetchedAt).toBe(NOW);
    expect(cached?.state.timeline.default).toBe('DirDefault_____________________________');

    // Corrupt payloads are ignored, never thrown.
    storage.setItem(FREENET_DIRECTORY_STORAGE_KEY, '{not json');
    expect(readDirectoryCache(storage)).toBeNull();
    storage.setItem(FREENET_DIRECTORY_STORAGE_KEY, JSON.stringify({ state: {}, fetchedAt: 1 }));
    expect(readDirectoryCache(storage)).toBeNull();
  });

  it('treats a cache entry as fresh within the TTL and stale after it', () => {
    const entry = { state: directoryState(), fetchedAt: NOW };
    expect(isDirectoryCacheFresh(entry, NOW)).toBe(true);
    expect(isDirectoryCacheFresh(entry, NOW + FREENET_DIRECTORY_CACHE_TTL_MS - 1)).toBe(true);
    expect(isDirectoryCacheFresh(entry, NOW + FREENET_DIRECTORY_CACHE_TTL_MS)).toBe(false);
    expect(isDirectoryCacheFresh(null, NOW)).toBe(false);
  });
});

describe('resolveTimelineTargets', () => {
  it('fetches the directory, maps targets and writes the cache', async () => {
    const storage = memoryStorage();
    const fetchDirectory = jest.fn(async (): Promise<FreenetDirectoryReply> => ({
      contract_id: 'dir-contract',
      state: directoryState(),
    }));
    const targets = await resolveTimelineTargets({
      fetchDirectory,
      storage,
      now: () => NOW,
    });
    expect(fetchDirectory).toHaveBeenCalledTimes(1);
    expect(targets.source).toBe('directory');
    expect(targets.defaultContractId).toBe('DirDefault_____________________________');
    expect(targets.shardIds).toEqual({
      '': 'DirDefault_____________________________',
      '0': 'DirShard0______________________________',
      '1': 'DirShard1______________________________',
    });
    expect(targets.retiredContractIds).toEqual(['OldContract_____________________________']);
    expect(targets.presenceCode).toBe('PresenceCodeBase58______________________');
    expect(targets.stale).toBe(false);
    expect(readDirectoryCache(storage)?.state.version).toBe(3);
  });

  it('respects an empty shards list and an empty retired list (no pinned backfill)', async () => {
    const storage = memoryStorage();
    const state = directoryState({
      timeline: {
        default: 'OnlyDefault_____________________________',
        shards: [],
        retired: [],
      },
    });
    const targets = await resolveTimelineTargets({
      fetchDirectory: async () => ({ contract_id: 'dir', state }),
      storage,
      now: () => NOW,
    });
    expect(targets.shardIds).toEqual({ '': 'OnlyDefault_____________________________' });
    expect(targets.retiredContractIds).toEqual([]);
  });

  it('uses a fresh cache without calling the node', async () => {
    const storage = memoryStorage();
    writeDirectoryCache({ state: directoryState(), fetchedAt: NOW }, storage);
    const fetchDirectory = jest.fn(async () => null);
    const targets = await resolveTimelineTargets({
      fetchDirectory,
      storage,
      now: () => NOW + 1_000,
    });
    expect(fetchDirectory).not.toHaveBeenCalled();
    expect(targets.source).toBe('cache');
    expect(targets.stale).toBe(false);
    expect(targets.defaultContractId).toBe('DirDefault_____________________________');
  });

  it('refetches after the TTL expires', async () => {
    const storage = memoryStorage();
    writeDirectoryCache(
      { state: directoryState({ version: 1 }), fetchedAt: NOW },
      storage,
    );
    const fetchDirectory = jest.fn(async (): Promise<FreenetDirectoryReply> => ({
      contract_id: 'dir-contract',
      state: directoryState({ version: 2 }),
    }));
    const targets = await resolveTimelineTargets({
      fetchDirectory,
      storage,
      now: () => NOW + FREENET_DIRECTORY_CACHE_TTL_MS + 1,
    });
    expect(fetchDirectory).toHaveBeenCalledTimes(1);
    expect(targets.source).toBe('directory');
    expect(readDirectoryCache(storage)?.state.version).toBe(2);
  });

  it('falls back to the stale cache when the fetch fails or state is null', async () => {
    const storage = memoryStorage();
    writeDirectoryCache({ state: directoryState(), fetchedAt: NOW }, storage);
    const later = NOW + FREENET_DIRECTORY_CACHE_TTL_MS + 1;
    const failed = await resolveTimelineTargets({
      fetchDirectory: async () => {
        throw new Error('node offline');
      },
      storage,
      now: () => later,
    });
    expect(failed.source).toBe('cache');
    expect(failed.stale).toBe(true);
    expect(failed.defaultContractId).toBe('DirDefault_____________________________');

    const unpublished = await resolveTimelineTargets({
      fetchDirectory: async () => ({ contract_id: 'dir', state: null }),
      storage,
      now: () => later,
    });
    expect(unpublished.source).toBe('cache');
  });

  it('uses pinned constants when nothing is cached and the node cannot answer', async () => {
    const storage = memoryStorage();
    const targets = await resolveTimelineTargets({
      fetchDirectory: async () => {
        throw new Error('command not found');
      },
      storage,
      now: () => NOW,
    });
    expect(targets).toEqual(fallbackTimelineTargets());
    expect(targets.source).toBe('fallback');
    expect(targets.defaultContractId).toBe(FREENET_TIMELINE_SHARD_IDS[''] as string);
    expect(targets.shardIds).toEqual({ ...FREENET_TIMELINE_SHARD_IDS });
    expect(targets.presenceCode).toBeNull();
  });

  it('works with no storage at all (cache disabled, never throws)', async () => {
    const targets = await resolveTimelineTargets({
      fetchDirectory: async () => ({
        contract_id: 'dir',
        state: directoryState(),
      }),
      storage: null,
      now: () => NOW,
    });
    expect(targets.source).toBe('directory');
    expect(targets.defaultContractId).toBe('DirDefault_____________________________');
  });
});
