/**
 * Tests for the presence module: parsing, LWW, future-clock clamp, the 30-day
 * dormancy rule (unknown = Active, local rows excluded) and the fail-soft
 * client over an injected transport/commands.
 */

import { describe, expect, it, jest } from 'bun:test';
import {
  FREENET_PRESENCE_DORMANT_MS,
  FREENET_PRESENCE_FUTURE_SKEW_MS,
  FreenetPresenceClient,
  clampPresenceAt,
  filterDormantAuthors,
  isPresenceDormant,
  parseFreenetPresence,
  parseFreenetPresenceState,
  presenceWins,
  publishOwnPresenceOnStartup,
  resetPresenceStartupPublishForTests,
  resolvePresenceLastActive,
  type FreenetPresenceState,
  type FreenetPresenceTransport,
} from '@/features/timeline/freenet-presence';
import type { FreenetContractStateRead } from '@/features/timeline/freenet-profile';

const AUTHOR = '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr';
const NOW = 1_800_000_000_000;

function presence(over: Partial<FreenetPresenceState> = {}): FreenetPresenceState {
  return {
    schema_version: 1,
    author: AUTHOR,
    version: 1,
    at: NOW - 1_000,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

const encode = (value: unknown): number[] =>
  Array.from(new TextEncoder().encode(JSON.stringify(value)));

function fakeTransport(read: FreenetContractStateRead | null) {
  const published: Array<{ instanceId: string; payload: string }> = [];
  const transport: FreenetPresenceTransport = {
    getState: async () => read ?? { ok: false },
    publishState: async (instanceId, payloadText) => {
      published.push({ instanceId, payload: payloadText });
      return true;
    },
    disconnect: () => {},
  };
  return { transport, published };
}

describe('presence parsing', () => {
  it('parses a valid record and treats empty/null bytes as unpublished', () => {
    expect(parseFreenetPresence(presence())).toEqual(presence());
    expect(parseFreenetPresenceState(encode(presence()))).toEqual(presence());
    expect(parseFreenetPresenceState([])).toBeNull();
    expect(parseFreenetPresenceState(encode(null))).toBeNull();
    expect(parseFreenetPresence({ ...presence(), schema_version: 2 })).toBeNull();
    expect(parseFreenetPresence({ ...presence(), version: 0 })).toBeNull();
    expect(parseFreenetPresence({ ...presence(), at: -1 })).toBeNull();
    // Integer checks: fractional version/at are rejected.
    expect(parseFreenetPresence({ ...presence(), version: 1.5 })).toBeNull();
    expect(parseFreenetPresence({ ...presence(), at: 1.5 })).toBeNull();
    expect(parseFreenetPresence({ ...presence(), pubkey: 'zz' })).toBeNull();
  });
});

describe('presence LWW and clamping', () => {
  it('clamps a future at to now + 5 minutes and leaves past values alone', () => {
    expect(clampPresenceAt(NOW + FREENET_PRESENCE_FUTURE_SKEW_MS * 10, NOW)).toBe(
      NOW + FREENET_PRESENCE_FUTURE_SKEW_MS,
    );
    expect(clampPresenceAt(NOW - 1_000, NOW)).toBe(NOW - 1_000);
    expect(clampPresenceAt(Number.NaN, NOW)).toBe(0);
    expect(clampPresenceAt(-5, NOW)).toBe(0);
  });

  it('picks the winner by version first, then at, then sig', () => {
    const low = presence({ version: 1, at: NOW });
    const high = presence({ version: 2, at: NOW - 10_000 });
    expect(presenceWins(high, low)).toBe(true);
    expect(presenceWins(low, high)).toBe(false);
    const early = presence({ version: 2, at: NOW - 5_000 });
    const late = presence({ version: 2, at: NOW - 1_000 });
    expect(presenceWins(early, late)).toBe(false);
    expect(presenceWins(late, early)).toBe(true);
    const sigA = presence({ version: 2, at: NOW, sig: 'aa'.repeat(70) });
    const sigB = presence({ version: 2, at: NOW, sig: 'bb'.repeat(70) });
    expect(presenceWins(sigB, sigA)).toBe(true);
  });

  it('resolves lastActiveAt per author from multiple records with clamping', () => {
    const map = resolvePresenceLastActive(
      [
        presence({ author: 'a', version: 1, at: NOW - 100 }),
        presence({ author: 'a', version: 3, at: NOW + 1_000_000_000 }),
        presence({ author: 'b', version: 1, at: NOW - 2_000 }),
        presence({ author: 'b', version: 2, at: NOW - 500 }),
      ],
      NOW,
    );
    expect(map.get('a')).toBe(NOW + FREENET_PRESENCE_FUTURE_SKEW_MS);
    expect(map.get('b')).toBe(NOW - 500);
  });
});

describe('30-day dormancy rule', () => {
  it('treats exactly 30 days as Active and anything beyond as Dormant', () => {
    expect(isPresenceDormant(NOW - FREENET_PRESENCE_DORMANT_MS, NOW)).toBe(false);
    expect(isPresenceDormant(NOW - FREENET_PRESENCE_DORMANT_MS - 1, NOW)).toBe(true);
    expect(isPresenceDormant(NOW - 1, NOW)).toBe(false);
    // Unknown presence (could not be fetched) is ALWAYS Active.
    expect(isPresenceDormant(undefined, NOW)).toBe(false);
    expect(isPresenceDormant(Number.NaN, NOW)).toBe(false);
  });

  it('keeps local rows and unknown authors, drops only dormant authors', () => {
    const lastActive = new Map<string, number>([
      ['active-author', NOW - 1_000],
      ['boundary-author', NOW - FREENET_PRESENCE_DORMANT_MS],
      ['dormant-author', NOW - FREENET_PRESENCE_DORMANT_MS - 1],
    ]);
    const items = [
      { id: 'local-row' },
      { id: 'local-tagged', authorId: null },
      { id: 'unknown-author-post', authorId: 'never-fetched' },
      { id: 'active-post', authorId: 'active-author' },
      { id: 'boundary-post', authorId: 'boundary-author' },
      { id: 'dormant-post', authorId: 'dormant-author' },
    ];
    const kept = filterDormantAuthors(items, lastActive, NOW);
    expect(kept.map((item) => item.id)).toEqual([
      'local-row',
      'local-tagged',
      'unknown-author-post',
      'active-post',
      'boundary-post',
    ]);
  });
});

describe('FreenetPresenceClient', () => {
  it('fetches and stores clamped lastActiveAt; unreadable authors stay absent', async () => {
    const { transport } = fakeTransport({
      ok: true,
      state: encode(presence({ at: NOW + 999_999_999 })),
    });
    const invoke = jest.fn(async (command: string) => {
      if (command === 'freenet_presence_instance_id') return 'presence-instance';
      return null;
    });
    const client = new FreenetPresenceClient({
      transport,
      invokeCommand: invoke,
      runtimeAvailable: () => true,
      now: () => NOW,
    });
    const map = await client.loadLastActive([AUTHOR, 'missing-author']);
    expect(map.get(AUTHOR)).toBe(NOW + FREENET_PRESENCE_FUTURE_SKEW_MS);
    expect(map.has('missing-author')).toBe(false);
    expect(filterDormantAuthors(
      [{ id: 'p1', authorId: AUTHOR }, { id: 'p2', authorId: 'missing-author' }],
      map,
      NOW,
    ).map((item) => item.id)).toEqual(['p1', 'p2']);
  });

  it('treats a failed GET or a different author record as unknown (Active)', async () => {
    const { transport } = fakeTransport({
      ok: true,
      state: encode(presence({ author: 'someone-else' })),
    });
    const client = new FreenetPresenceClient({
      transport,
      invokeCommand: async (command) =>
        command === 'freenet_presence_instance_id' ? 'presence-instance' : null,
      runtimeAvailable: () => true,
      now: () => NOW,
    });
    expect(await client.fetchAuthorLastActive(AUTHOR)).toBeNull();
    expect(client.lastActiveFor(AUTHOR)).toBeUndefined();

    // A failed GET (ok: false) is also unknown → Active (absent from map).
    const { transport: failing } = fakeTransport(null);
    const failedClient = new FreenetPresenceClient({
      transport: failing,
      invokeCommand: async (command) =>
        command === 'freenet_presence_instance_id' ? 'presence-instance' : null,
      runtimeAvailable: () => true,
      now: () => NOW,
    });
    expect(await failedClient.fetchAuthorLastActive(AUTHOR)).toBeNull();
    expect(failedClient.lastActiveMap().has(AUTHOR)).toBe(false);
    // A failed GET is NOT cached as visited: a later load retries it.
    expect(failedClient.hasVisited(AUTHOR)).toBe(false);
    expect(
      filterDormantAuthors([{ id: 'post', authorId: AUTHOR }], failedClient.lastActiveMap(), NOW),
    ).toHaveLength(1);
  });

  it('loads authors in bounded parallel and skips already-visited authors', async () => {
    const authors = Array.from({ length: 10 }, (_, i) => `author-${i}`);
    let active = 0;
    let peak = 0;
    const stored = new Map<string, number[]>();
    for (const author of authors) {
      stored.set(author, encode(presence({ author, at: NOW - 1_000 })));
    }
    const transport: FreenetPresenceTransport = {
      getState: async (instanceId) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        const state = stored.get(instanceId);
        return state === undefined ? { ok: false } : { ok: true, state };
      },
      publishState: async () => true,
      disconnect: () => {},
    };
    const client = new FreenetPresenceClient({
      transport,
      invokeCommand: async (command, args) =>
        command === 'freenet_presence_instance_id'
          ? String(args?.authorId)
          : null,
      runtimeAvailable: () => true,
      now: () => NOW,
    });
    const map = await client.loadLastActive(authors);
    expect(map.size).toBe(10);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    // Visited authors are cached: a second load does no extra GETs.
    const visitsBefore = authors.filter((a) => client.hasVisited(a)).length;
    expect(visitsBefore).toBe(10);
    await client.loadLastActive(authors);
    expect(authors.filter((a) => client.hasVisited(a)).length).toBe(10);
  });

  it('publishes own presence once with version+1 and fail-softs on failure', async () => {
    resetPresenceStartupPublishForTests();
    const { transport, published } = fakeTransport({
      ok: true,
      state: encode(presence({ author: AUTHOR, version: 4, at: NOW - 100 })),
    });
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const invoke = jest.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args: args ?? {} });
      if (command === 'freenet_presence_instance_id') return 'presence-instance';
      if (command === 'freenet_presence_sign') {
        return presence({
          author: AUTHOR,
          version: Number(args?.version),
          at: Number(args?.at),
        });
      }
      if (command === 'freenet_presence_contract_put') {
        return { contract_id: 'presence-instance', skipped: true, wasm_bytes: 1 };
      }
      return null;
    });
    const client = new FreenetPresenceClient({
      transport,
      invokeCommand: invoke,
      runtimeAvailable: () => true,
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      now: () => NOW,
    });
    expect(await publishOwnPresenceOnStartup(client)).toBe(true);
    expect(calls.find((c) => c.command === 'freenet_presence_sign')?.args.version).toBe(5);
    expect(calls.find((c) => c.command === 'freenet_presence_sign')?.args.expectedAuthorId).toBe(AUTHOR);
    expect(calls.find((c) => c.command === 'freenet_presence_contract_put')?.args.authorId).toBe(AUTHOR);
    expect(published).toHaveLength(1);
    expect(published[0]?.instanceId).toBe('presence-instance');
    expect(parseFreenetPresenceState(
      Array.from(new TextEncoder().encode(published[0]?.payload ?? '')),
    )?.version).toBe(5);
    // Second startup call is a no-op in the same process after a SUCCESS.
    expect(await publishOwnPresenceOnStartup(client)).toBe(false);
    expect(published).toHaveLength(1);

    // A failure does NOT latch: a later call retries and can succeed.
    resetPresenceStartupPublishForTests();
    let unlocked = false;
    const retryClient = new FreenetPresenceClient({
      transport,
      invokeCommand: invoke,
      runtimeAvailable: () => true,
      fetchStatus: async () =>
        unlocked ? { unlocked: true, authorId: AUTHOR } : { unlocked: false, authorId: null },
      now: () => NOW,
    });
    expect(await publishOwnPresenceOnStartup(retryClient)).toBe(false);
    unlocked = true;
    expect(await publishOwnPresenceOnStartup(retryClient)).toBe(true);
    // Now latched.
    expect(await publishOwnPresenceOnStartup(retryClient)).toBe(false);

    resetPresenceStartupPublishForTests();
    const lockedClient = new FreenetPresenceClient({
      transport,
      invokeCommand: invoke,
      runtimeAvailable: () => true,
      fetchStatus: async () => ({ unlocked: false, authorId: null }),
      now: () => NOW,
    });
    expect(await lockedClient.publishOwnPresence()).toBe(false);
    const offlineClient = new FreenetPresenceClient({
      transport,
      invokeCommand: invoke,
      runtimeAvailable: () => false,
      now: () => NOW,
    });
    expect(await offlineClient.publishOwnPresence()).toBe(false);
  });
});
