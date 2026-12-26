/**
 * Tests for the timeline shard layer: pure shard-selection helpers and the
 * client's cross-shard read merge / write placement / InvalidState fallback.
 * No socket or real contract is touched — a scripted node answers per contract
 * key (shard), so every shard GET/UPDATE is observable.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ContractKey, type ResponseHandler } from '@freenetorg/freenet-stdlib';
import {
  FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
  FREENET_TIMELINE_CONTRACT_ID,
  FREENET_TIMELINE_SHARD_CAPACITY,
  FREENET_TIMELINE_SHARD_IDS,
  FREENET_TIMELINE_SHARD_LABELS,
  FreenetTimelineClient,
  isShardCapacityError,
  isShardFullError,
  isShardMissingError,
  resolveWriteShard,
  timelineShardContractId,
  timelineShards,
  writeShardCandidates,
  type FreenetConnection,
  type FreenetConnectionFactory,
  type FreenetLikeSet,
  type FreenetPost,
  type TimelineShardOccupancy,
} from '@/features/timeline/freenet-timeline';

const DEFAULT_ID = FREENET_TIMELINE_SHARD_IDS[''] as string;
const SHARD0_ID = FREENET_TIMELINE_SHARD_IDS['0'] as string;
const SHARD1_ID = FREENET_TIMELINE_SHARD_IDS['1'] as string;
const KNOWN_IDS = [DEFAULT_ID, SHARD0_ID, SHARD1_ID];
const KEY_BYTES = new Map<string, number[]>(
  KNOWN_IDS.map((id) => [id, Array.from(ContractKey.fromInstanceId(id).bytes())]),
);

const encode = (value: string): number[] =>
  Array.from(new TextEncoder().encode(value));

function makePost(over: Partial<FreenetPost> & { id: string }): FreenetPost {
  return {
    author: 'author-1',
    handle: '@yosia',
    message: 'shard post',
    created_at: 1_766_100_000_000,
    parent: null,
    comments_enabled: false,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

function makeLikeSet(
  author: string,
  over: Partial<FreenetLikeSet> = {},
): FreenetLikeSet {
  return {
    author,
    liked_post_ids: ['a'.repeat(64)],
    updated_at: 1_766_100_000_000,
    version: 1,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

function occupancy(
  rows: Array<{ label: string; posts: number; likes: number }>,
): TimelineShardOccupancy[] {
  return rows.map((row) => ({
    ...row,
    contractId: timelineShardContractId(row.label) ?? row.label,
  }));
}

/* ------------------------------------------------------------------------ */
/* Pure shard helpers                                                        */
/* ------------------------------------------------------------------------ */

describe('timeline shards — pure helpers', () => {
  it('pins the known shard labels in read/write order', () => {
    expect(FREENET_TIMELINE_SHARD_CAPACITY).toBe(200);
    expect(FREENET_TIMELINE_SHARD_IDS).toEqual({
      '': 'GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j',
      '0': '35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC',
      '1': 'HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1',
    });
    expect(FREENET_TIMELINE_CONTRACT_ID).toBe(
      'GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j',
    );
    expect(FREENET_TIMELINE_SHARD_LABELS).toEqual(['', '0', '1']);
    expect(FREENET_TIMELINE_CONTRACT_ID).toBe(DEFAULT_ID);
    expect(timelineShards().map((shard) => [shard.label, shard.contractId])).toEqual([
      ['', DEFAULT_ID],
      ['0', SHARD0_ID],
      ['1', SHARD1_ID],
    ]);
    expect(timelineShardContractId('nope')).toBeNull();
  });

  it('Rust timeline ids are known to the web layer (current or retired)', () => {
    const rustSource = readFileSync(
      new URL('../../../src-tauri/src/freenet_node.rs', import.meta.url),
      'utf8',
    );
    // The web layer may pin a newer key than the currently-built Rust binary
    // (the contract WASM rebuild lands in src-tauri separately). What must
    // never happen is an id the web layer has never heard of: every Rust id
    // resolves to the current pinned constants OR the retired replay list.
    const rustTimeline = /const TIMELINE_CONTRACT_ID: &str = "([^"]+)";/.exec(
      rustSource,
    )?.[1];
    expect(rustTimeline).toBeDefined();
    const known = new Set([
      FREENET_TIMELINE_CONTRACT_ID,
      FREENET_TIMELINE_SHARD_IDS['0'] as string,
      FREENET_TIMELINE_SHARD_IDS['1'] as string,
      ...FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
    ]);
    expect(known.has(rustTimeline as string)).toBe(true);
    for (const match of rustSource.matchAll(/\(Some\("([01])"\), "([^"]+)"\)/g)) {
      expect(known.has(match[2] as string)).toBe(true);
    }
  });

  it('keeps the retired timeline ids in the retired list, not the pinned current ids', () => {
    const retired = FREENET_RETIRED_TIMELINE_CONTRACT_IDS;
    for (const id of [
      'DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk',
      'GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG',
      '2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ',
      'CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo',
      '2FxSfNkzEdbLsHhWBzPwM71hoxNBmvW9Wb64N85FarUH',
      'Eype2zDXb1EaTs1fcNjeqV9aisaC6qRnVJJrSswE8d3U',
      'AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6',
      '7f5jZExqDLhX3NLRfKrMxaUaqMLWbyehWFKV86qBShYM',
      '5kK13c5U2Lhp2nqAsREe5zJuENQdkVmzwjuaTWcw3yUX',
    ]) {
      expect(retired).toContain(id);
    }
    expect(retired).not.toContain(FREENET_TIMELINE_CONTRACT_ID);
    expect(retired).not.toContain(FREENET_TIMELINE_SHARD_IDS['0'] as string);
    expect(retired).not.toContain(FREENET_TIMELINE_SHARD_IDS['1'] as string);
  });

  it('documents the intended TS-vs-Rust retired difference (E6Zh only in TS replay list)', () => {
    const rustSource = readFileSync(
      new URL('../../../src-tauri/src/freenet_node.rs', import.meta.url),
      'utf8',
    );
    const start = rustSource.indexOf('const RETIRED_TIMELINE_CONTRACT_IDS');
    expect(start).toBeGreaterThan(-1);
    const block = rustSource.slice(start, rustSource.indexOf('];', start));
    const e6zh = 'E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ';
    // TS replay list MUST include E6Zh (it shares the v3 wire format).
    expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(e6zh);
    // Rust's node-side purge list deliberately keeps E6Zh out until web
    // migration is confirmed (documented in the vendored WASM README).
    expect(block).not.toContain(e6zh);
    // Everything else in the Rust retired list is also in the TS list.
    for (const match of block.matchAll(/"([1-9A-HJ-NP-Za-km-z]{43,44})"/g)) {
      expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(match[1]);
    }
  });

  it('prefers runtime-resolved shard ids over the pinned fallback map', () => {
    const resolved = {
      '': DEFAULT_ID,
      '0': '9'.repeat(43),
      '1': '8'.repeat(43),
    };
    expect(
      timelineShards(DEFAULT_ID, resolved).map((shard) => [
        shard.label,
        shard.contractId,
      ]),
    ).toEqual([
      ['', DEFAULT_ID],
      ['0', resolved['0']],
      ['1', resolved['1']],
    ]);
    expect(timelineShardContractId('0', resolved)).toBe(resolved['0']);
    // A missing or empty label falls back to the pinned map.
    expect(timelineShardContractId('1', { '0': resolved['0'] })).toBe(SHARD1_ID);
    expect(timelineShardContractId('', { '': '' })).toBe(DEFAULT_ID);
    expect(timelineShardContractId('0', { '0': '' })).toBe(SHARD0_ID);
  });

  it('resolveWriteShard picks the first shard with room for the collection', () => {
    const shards = occupancy([
      { label: '', posts: 200, likes: 10 },
      { label: '0', posts: 5, likes: 200 },
      { label: '1', posts: 0, likes: 0 },
    ]);
    // Posts: default is full, "0" has room.
    expect(resolveWriteShard(shards, 'post')?.label).toBe('0');
    // Likes: default still has room even though its posts are full.
    expect(resolveWriteShard(shards, 'like')?.label).toBe('');

    const likesFull = occupancy([
      { label: '', posts: 0, likes: 200 },
      { label: '0', posts: 0, likes: 200 },
    ]);
    expect(resolveWriteShard(likesFull, 'like')).toBeNull();
    expect(resolveWriteShard(occupancy([]), 'post')).toBeNull();
  });

  it('writeShardCandidates returns the target and later shards for fallback', () => {
    const shards = occupancy([
      { label: '', posts: 200, likes: 0 },
      { label: '0', posts: 0, likes: 0 },
      { label: '1', posts: 0, likes: 0 },
    ]);
    expect(writeShardCandidates(shards, 'post').map((s) => s.label)).toEqual([
      '0',
      '1',
    ]);
    expect(
      writeShardCandidates(shards, 'like').map((s) => s.label),
    ).toEqual(['', '0', '1']);
    const allFull = occupancy([
      { label: '', posts: 200, likes: 0 },
      { label: '0', posts: 200, likes: 0 },
    ]);
    expect(writeShardCandidates(allFull, 'post')).toEqual([]);
  });

  it('recognises InvalidState failover and confirms capacity separately', () => {
    // The real node wording for InvalidState is "trying to read an invalid state".
    expect(isShardFullError(new Error('trying to read an invalid state'))).toBe(true);
    expect(isShardFullError(new Error('ContractError::InvalidState'))).toBe(true);
    expect(isShardFullError({ cause: 'InvalidState' })).toBe(true);
    expect(isShardFullError('invalid state: too many posts')).toBe(true);
    expect(isShardFullError('contract rejected delta')).toBe(false);

    // Only confirmed capacity overflow may permanently mark a shard full.
    expect(isShardCapacityError(new Error('InvalidState: max posts exceeded'))).toBe(true);
    expect(isShardCapacityError('invalid state: too many posts')).toBe(true);
    expect(isShardCapacityError('MAX_LIKE_SETS reached')).toBe(true);
    expect(isShardCapacityError('state byte cap exceeded (MAX_STATE_BYTES)')).toBe(true);
    // Generic InvalidState is NOT confirmed capacity.
    expect(isShardCapacityError(new Error('trying to read an invalid state'))).toBe(false);
    expect(isShardCapacityError(new Error('ContractError::InvalidState'))).toBe(false);
    expect(isShardCapacityError({ cause: 'InvalidState' })).toBe(false);
  });

  it('recognises uncreated-shard errors', () => {
    expect(isShardMissingError(new Error('contract GT7n not found'))).toBe(true);
    expect(isShardMissingError('contract does not exist')).toBe(true);
    expect(isShardMissingError(new Error('timeout waiting for get'))).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* Scripted per-shard node                                                   */
/* ------------------------------------------------------------------------ */

interface FakeShard {
  posts?: FreenetPost[];
  likes?: FreenetLikeSet[];
  /** Raw GET body override (for corrupt/invalid-state tests). */
  rawState?: string;
  /** GET rejection message (e.g. an uncreated shard). */
  getError?: string;
  /** UPDATE rejection message (e.g. `InvalidState` from a full shard). */
  updateError?: string;
}

function shardNode(initial: Record<string, FakeShard>) {
  const shards = new Map<string, FakeShard>();
  for (const [id, shard] of Object.entries(initial)) {
    shards.set(id, {
      ...shard,
      posts: [...(shard.posts ?? [])],
      likes: [...(shard.likes ?? [])],
    });
  }
  const getOrder: string[] = [];
  const updateOrder: string[] = [];

  const idOf = (request: unknown): string => {
    const key = (request as { key?: { bytes?: () => Uint8Array; instance?: { data?: number[] } } }).key;
    let data: number[] = [];
    if (typeof key?.bytes === 'function') data = Array.from(key.bytes());
    else if (Array.isArray(key?.instance?.data)) data = key.instance.data;
    for (const [id, bytes] of KEY_BYTES) {
      if (bytes.length === data.length && bytes.every((b, i) => b === data[i])) {
        return id;
      }
    }
    return 'unknown';
  };

  const factory: FreenetConnectionFactory = (_url, handler: ResponseHandler) => {
    handler.onOpen();
    return {
      get: async (request: unknown) => {
        const id = idOf(request);
        getOrder.push(id);
        const shard = shards.get(id);
        if (shard === undefined) throw new Error(`contract ${id} not found`);
        if (shard.getError !== undefined) throw new Error(shard.getError);
        if (shard.rawState !== undefined) return { state: encode(shard.rawState) };
        return {
          state: encode(
            JSON.stringify({ posts: shard.posts ?? [], likes: shard.likes ?? [] }),
          ),
        };
      },
      subscribe: async () => {},
      update: async (request: unknown) => {
        const id = idOf(request);
        updateOrder.push(id);
        const shard = shards.get(id);
        if (shard === undefined) throw new Error(`contract ${id} not found`);
        if (shard.updateError !== undefined) throw new Error(shard.updateError);
        const delta = (
          request as { data?: { updateData?: { delta?: number[] } } }
        ).data?.updateData?.delta;
        if (Array.isArray(delta)) {
          const payload = JSON.parse(
            new TextDecoder().decode(Uint8Array.from(delta)),
          ) as { posts?: FreenetPost[]; likes?: FreenetLikeSet[] };
          const posts = shard.posts ?? (shard.posts = []);
          const likes = shard.likes ?? (shard.likes = []);
          for (const post of payload.posts ?? []) {
            if (!posts.some((item) => item.id === post.id)) posts.push(post);
          }
          for (const incoming of payload.likes ?? []) {
            const index = likes.findIndex((item) => item.author === incoming.author);
            if (index === -1) likes.push(incoming);
            else {
              const current = likes[index] as FreenetLikeSet;
              if (
                incoming.version > current.version ||
                (incoming.version === current.version &&
                  incoming.updated_at >= current.updated_at)
              ) {
                likes[index] = incoming;
              }
            }
          }
        }
        return { summary: [] };
      },
      disconnect: async () => {},
    } as unknown as FreenetConnection;
  };

  return { shards, factory, getOrder, updateOrder };
}

async function flush(times = 20): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await Promise.resolve();
}

const postsRange = (count: number, prefix: string): FreenetPost[] =>
  Array.from({ length: count }, (_, index) =>
    makePost({ id: `${prefix}-${index}`, message: `${prefix} ${index}` }),
  );

describe('FreenetTimelineClient — sharded reads and writes', () => {
  let clients: FreenetTimelineClient[] = [];

  beforeEach(() => {
    clients = [];
    jest.useFakeTimers();
  });

  afterEach(() => {
    for (const client of clients) client.disconnect();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function build(initial: Record<string, FakeShard>) {
    const node = shardNode(initial);
    const client = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: node.factory,
    });
    clients.push(client);
    return { ...node, client };
  }

  it('merges posts and likes across full shards', async () => {
    const node = build({
      [DEFAULT_ID]: {
        posts: postsRange(200, 'default'),
        likes: [makeLikeSet('author-a')],
      },
      [SHARD0_ID]: {
        posts: postsRange(3, 'shard0'),
        likes: [makeLikeSet('author-b')],
      },
    });
    const received: Array<{ posts: readonly FreenetPost[]; likes: readonly FreenetLikeSet[] }> = [];
    expect(
      await node.client.subscribe((posts, likes) => {
        received.push({ posts, likes: likes ?? [] });
      }),
    ).toBe(true);
    await flush();
    expect(node.getOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    expect(received).toHaveLength(1);
    expect(received[0]?.posts).toHaveLength(203);
    expect(received[0]?.posts.map((item) => item.id)).toContain('shard0-0');
    expect(received[0]?.likes.map((item) => item.author).sort()).toEqual([
      'author-a',
      'author-b',
    ]);
  });

  it('stops reading at the first shard that is not full', async () => {
    const node = build({
      [DEFAULT_ID]: { posts: postsRange(2, 'default') },
      [SHARD0_ID]: { posts: postsRange(5, 'shard0') },
    });
    const received: FreenetPost[][] = [];
    expect(
      await node.client.subscribe((posts) => received.push([...posts])),
    ).toBe(true);
    await flush();
    expect(node.getOrder).toEqual([DEFAULT_ID]);
    expect(received[0]?.map((item) => item.id)).toEqual([
      'default-0',
      'default-1',
    ]);
  });

  it('treats an uncreated later shard as missing, keeping the shards already read', async () => {
    const node = build({
      [DEFAULT_ID]: { posts: postsRange(200, 'default') },
      [SHARD0_ID]: { getError: 'contract GT7n not found' },
    });
    const received: FreenetPost[][] = [];
    expect(
      await node.client.subscribe((posts) => received.push([...posts])),
    ).toBe(true);
    await flush();
    expect(node.getOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    expect(received).toHaveLength(1);
    expect(received[0]).toHaveLength(200);
  });

  it('does not emit empty state when a visited shard is invalid', async () => {
    const node = build({
      [DEFAULT_ID]: { posts: postsRange(200, 'default') },
      [SHARD0_ID]: { rawState: '{not json' },
    });
    const seen: unknown[] = [];
    expect(
      await node.client.subscribe((posts, likes) => {
        seen.push({ posts, likes });
      }),
    ).toBe(true);
    await flush();
    expect(node.getOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    expect(seen).toEqual([]);
  });

  it('writes to the next shard once the current shard is at 200 posts', async () => {
    const node = build({
      [DEFAULT_ID]: { posts: postsRange(200, 'default') },
      [SHARD0_ID]: { posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    const fresh = makePost({ id: 'fresh-post', message: 'overflow' });
    expect(await node.client.publishPost(fresh)).toBe(true);
    expect(node.updateOrder).toEqual([SHARD0_ID]);
    expect(
      node.shards.get(SHARD0_ID)?.posts?.some((item) => item.id === 'fresh-post'),
    ).toBe(true);
    expect(node.shards.get(DEFAULT_ID)?.posts).toHaveLength(200);
  });

  it('falls back to the next shard when a shard rejects with InvalidState', async () => {
    const node = build({
      [DEFAULT_ID]: {
        posts: postsRange(3, 'default'),
        updateError: 'InvalidState: max posts exceeded',
      },
      [SHARD0_ID]: { posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    const fresh = makePost({ id: 'fallback-post', message: 'fallback' });
    expect(await node.client.publishPost(fresh)).toBe(true);
    expect(node.updateOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    expect(
      node.shards.get(SHARD0_ID)?.posts?.some((item) => item.id === 'fallback-post'),
    ).toBe(true);
  });

  it('writes a like set to the next shard once likes reach 200', async () => {
    const likes = Array.from({ length: 200 }, (_, index) =>
      makeLikeSet(`author-${index}`),
    );
    const node = build({
      [DEFAULT_ID]: { posts: [], likes },
      [SHARD0_ID]: { posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    const fresh = makeLikeSet('new-author', {
      liked_post_ids: ['c'.repeat(64)],
      version: 1,
    });
    expect(await node.client.publishLikeSet(fresh)).toBe(true);
    expect(node.updateOrder).toEqual([SHARD0_ID]);
    expect(
      node.shards.get(SHARD0_ID)?.likes?.some((item) => item.author === 'new-author'),
    ).toBe(true);
  });

  it('treats an uncreated shard as a write target when the previous shard is full', async () => {
    const node = build({
      [DEFAULT_ID]: { posts: postsRange(200, 'default') },
      // GET says "uncreated", but the contract can still accept a write (hosted
      // without state yet) — the write must go to this shard, not the default.
      [SHARD0_ID]: { getError: 'contract GT7n not found', posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    // Remove the GET error so the verification GET after the write succeeds.
    const shard0 = node.shards.get(SHARD0_ID);
    if (shard0 !== undefined) delete shard0.getError;
    node.updateOrder.length = 0;
    const fresh = makePost({ id: 'uncreated-target', message: 'next shard' });
    expect(await node.client.publishPost(fresh)).toBe(true);
    expect(node.updateOrder).toEqual([SHARD0_ID]);
  });

  it('failovers on the real InvalidState wording and marks full only after another shard accepts the delta', async () => {
    const node = build({
      [DEFAULT_ID]: {
        posts: postsRange(3, 'default'),
        updateError: 'ContractError::InvalidState',
      },
      [SHARD0_ID]: { posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    const first = makePost({ id: 'invalid-state-post', message: 'first' });
    // The write continues to the next candidate for THIS write…
    expect(await node.client.publishPostNow(first)).toBe(true);
    expect(node.updateOrder).toEqual([DEFAULT_ID, SHARD0_ID]);

    // …the next shard ACCEPTED the same delta, so the rejecting shard is now
    // marked full for this session and skipped on the next write.
    node.updateOrder.length = 0;
    const second = makePost({ id: 'second-post', message: 'second' });
    expect(await node.client.publishPostNow(second)).toBe(true);
    expect(node.updateOrder).toEqual([SHARD0_ID]);
  });

  it('does NOT mark full when the InvalidState rejection never failovers', async () => {
    const node = build({
      [DEFAULT_ID]: {
        posts: postsRange(3, 'default'),
        updateError: 'ContractError::InvalidState',
      },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    expect(
      await node.client.publishPostNow(makePost({ id: 'no-failover', message: 'x' })),
    ).toBe(false);
    // Nothing accepted the delta → the shard stays usable for the next try.
    node.updateOrder.length = 0;
    expect(
      await node.client.publishPostNow(makePost({ id: 'retry', message: 'y' })),
    ).toBe(false);
    expect(node.updateOrder[0]).toBe(DEFAULT_ID);
  });

  it('marks the shard full when the rejection message itself confirms capacity', async () => {
    const node = build({
      [DEFAULT_ID]: {
        posts: postsRange(3, 'default'),
        updateError: 'InvalidState: max posts exceeded',
      },
      [SHARD0_ID]: { posts: [], likes: [] },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    node.updateOrder.length = 0;
    expect(
      await node.client.publishPostNow(makePost({ id: 'msg-1', message: 'a' })),
    ).toBe(true);
    expect(node.updateOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    node.updateOrder.length = 0;
    expect(
      await node.client.publishPostNow(makePost({ id: 'msg-2', message: 'b' })),
    ).toBe(true);
    expect(node.updateOrder).toEqual([SHARD0_ID]);
  });

  it('fails closed with error (not empty) when the only read is a missing error', async () => {
    const node = build({
      [DEFAULT_ID]: { getError: 'contract not found' },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    const detailed = await node.client.loadFullStateDetailed();
    expect(detailed.kind).toBe('error');
  });

  it('reports empty only when a shard answers with empty bytes', async () => {
    const node = build({
      [DEFAULT_ID]: { rawState: '' },
    });
    expect(await node.client.subscribe(() => {})).toBe(true);
    await flush();
    const detailed = await node.client.loadFullStateDetailed();
    expect(detailed.kind).toBe('empty');
  });
});

describe('FreenetTimelineClient — directory target injection', () => {
  it('uses the directory default/shard ids instead of pinned constants', async () => {
    const node = shardNode({
      [SHARD0_ID]: { posts: [makePost({ id: 'dir-post' })], likes: [] },
      [SHARD1_ID]: { posts: [], likes: [] },
    });
    const client = new FreenetTimelineClient({
      createConnection: node.factory,
      resolveTargets: async () => ({
        source: 'directory',
        defaultContractId: SHARD0_ID,
        shardIds: { '': SHARD0_ID, '0': SHARD1_ID },
        retiredContractIds: [],
        presenceCode: null,
      }),
    });
    try {
      expect(await client.subscribe(() => {})).toBe(true);
      await flush();
      expect(node.getOrder[0]).toBe(SHARD0_ID);
      const state = await client.loadFullState();
      expect(state.posts.map((p) => p.id)).toEqual(['dir-post']);
    } finally {
      client.disconnect();
    }
  });
});

describe('FreenetTimelineClient — directory shard layout is exact', () => {
  it('uses ONLY the directory shards (no pinned backfill for missing labels)', async () => {
    const node = shardNode({
      [DEFAULT_ID]: { posts: postsRange(200, 'default'), likes: [] },
      [SHARD0_ID]: { posts: postsRange(200, 'shard0'), likes: [] },
      [SHARD1_ID]: { posts: [makePost({ id: 'pinned-only' })], likes: [] },
    });
    const client = new FreenetTimelineClient({
      createConnection: node.factory,
      resolveTargets: async () => ({
        source: 'directory',
        defaultContractId: DEFAULT_ID,
        // Directory declares only '' and '0' — pinned '1' must NOT be mixed in.
        shardIds: { '': DEFAULT_ID, '0': SHARD0_ID },
        retiredContractIds: [],
        presenceCode: null,
      }),
    });
    try {
      expect(await client.subscribe(() => {})).toBe(true);
      await flush();
      // Both declared shards are full, so a pinned '1' would have been read if
      // the layout were backfilled. Only the directory's two shards are read.
      expect(node.getOrder).toEqual([DEFAULT_ID, SHARD0_ID]);
    } finally {
      client.disconnect();
    }
  });
});
