/**
 * Tests for the Freenet handle layer (docs §10.13).
 * ---------------------------------------------------------------------------
 * No Rust process and no node is started: the pure rules and the claim/release
 * flows are driven through injected ports, and the WS client through a scripted
 * connection. What matters here:
 * - the canonical-slug rule matches the contract (no `@`, lowercase, no edge `_`/`.`),
 * - a wire state the contract would reject is dropped (fail-closed),
 * - a handle actively held by another identity is `taken` without signing,
 * - a released handle reads as unclaimed and can be claimed by anyone,
 * - only the owner can release (a non-owner gets `not-owner` and no signature),
 * - an unreachable node / missing WASM / failed PUT never throws.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as flatbuffers from 'flatbuffers';
import {
  ClientRequest,
  ClientRequestT,
  ClientRequestType,
  ContractRequestT,
  ContractRequestType,
} from '@freenetorg/freenet-stdlib/client-request';
import {
  FREENET_HANDLE_MAX_BYTES,
  FreenetHandleClient,
  canonicalizeHandle,
  claimHandleWith,
  handleIsCanonical,
  handleOwnershipOf,
  parseFreenetHandleState,
  parseFreenetHandleStateBytes,
  releaseHandleWith,
  type FreenetHandleConnection,
  type FreenetHandleState,
  type HandleFlowDeps,
} from '@/features/timeline/freenet-handle';

const INSTANCE = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
const OWNER = '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';
const OTHER_OWNER = 'ETCxYCQ85bbyYfVXtMfqnyg9YcLKky8SeCAJBJvNj2t1';
const HANDLE = 'yosiakefas';

/**
 * Encode a request the way `FreenetWsApi.sendRequest` does: throws on an
 * unserializable request (missing `pack()`, unset required FlatBuffers field).
 */
function packPutRequest(request: unknown): Uint8Array {
  const message = new ClientRequestT(
    ClientRequestType.ContractRequest,
    new ContractRequestT(ContractRequestType.Put, request as never),
  );
  const builder = new flatbuffers.Builder(1024);
  const offset = message.pack(builder);
  ClientRequest.finishClientRequestBuffer(builder, offset);
  return builder.asUint8Array();
}

function state(overrides: Partial<FreenetHandleState> = {}): FreenetHandleState {
  return {
    handle: HANDLE,
    owner: OWNER,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    claimed_at: 1_730_000_000_000,
    released: false,
    ...overrides,
  };
}

function encode(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

/* ------------------------------------------------------------------------ */
/* Pure rules                                                               */
/* ------------------------------------------------------------------------ */

describe('handleIsCanonical', () => {
  it('pins the contract cap at 24 bytes (the instance key, not a display cap)', () => {
    expect(FREENET_HANDLE_MAX_BYTES).toBe(24);
    // The cap is the uniqueness key: 24 exactly is one handle, 25 is none.
    expect(handleIsCanonical('a'.repeat(24))).toBe(true);
    expect(handleIsCanonical('a'.repeat(25))).toBe(false);
    // A realistic 13-byte derived handle fits comfortably inside the cap.
    expect(handleIsCanonical('yoshia_kefasu')).toBe(true);
    expect(handleIsCanonical('yosia_kefasu')).toBe(true);
  });

  it('accepts the contract alphabet and refuses the rest', () => {
    for (const ok of ['a', 'yosiakefas', 'y0s1a', 'a_b', 'a.b', 'a'.repeat(FREENET_HANDLE_MAX_BYTES)]) {
      expect(handleIsCanonical(ok)).toBe(true);
    }
    for (const bad of [
      '',
      'Yosiakefas',
      '@yosiakefas',
      '_a',
      '.a',
      'a_',
      'a.',
      'a b',
      'a-b',
      'a/b',
      '日本語',
      'a'.repeat(FREENET_HANDLE_MAX_BYTES + 1),
    ]) {
      expect(handleIsCanonical(bad)).toBe(false);
    }
  });
});

describe('parseFreenetHandleState', () => {
  it('parses a well-formed wire state', () => {
    expect(parseFreenetHandleState(state())).toEqual(state());
  });

  it('drops anything the contract would refuse (fail-closed)', () => {
    expect(parseFreenetHandleState(null)).toBeNull();
    expect(parseFreenetHandleState({ ...state(), handle: 'Yosiakefas' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), handle: '' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), owner: '' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), owner: 'x'.repeat(65) })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), pubkey: 'AA'.repeat(38) })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), sig: '' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), sig: 'zz' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), claimed_at: 'now' })).toBeNull();
    expect(parseFreenetHandleState({ ...state(), released: 'no' })).toBeNull();
  });

  it('reads empty bytes and null as "never claimed"', () => {
    expect(parseFreenetHandleStateBytes([])).toBeNull();
    expect(parseFreenetHandleStateBytes(encode(null))).toBeNull();
    expect(parseFreenetHandleStateBytes(encode(state()))).toEqual(state());
  });
});

describe('handleOwnershipOf', () => {
  it('reports an active claim as claimed and a release as free', () => {
    expect(handleOwnershipOf(null)).toBeNull();
    expect(handleOwnershipOf(state())).toEqual({ owner: OWNER, claimed: true });
    expect(handleOwnershipOf(state({ released: true }))).toEqual({
      owner: OWNER,
      claimed: false,
    });
  });
});

describe('canonicalizeHandle', () => {
  it('leaves an already canonical slug unchanged', () => {
    for (const ok of ['yosiakefas', 'kitsune', 'a_b.c', 'a'.repeat(FREENET_HANDLE_MAX_BYTES)]) {
      expect(canonicalizeHandle(ok)).toBe(ok);
    }
  });

  it('truncates over the cap and strips a trailing separator the cut exposed', () => {
    const long = 'a'.repeat(FREENET_HANDLE_MAX_BYTES) + 'zzz';
    expect(canonicalizeHandle(long)).toBe('a'.repeat(FREENET_HANDLE_MAX_BYTES));
    // 'a' * 23 + '_' + 'b' → cut at 24 exposes the `_`, which must go.
    const cutOnSeparator = 'a'.repeat(FREENET_HANDLE_MAX_BYTES - 1) + '_b';
    const got = canonicalizeHandle(cutOnSeparator);
    expect(got).toBe('a'.repeat(FREENET_HANDLE_MAX_BYTES - 1));
    expect(handleIsCanonical(got)).toBe(true);
  });

  it('generates a canonical fallback when nothing ASCII survives (Japanese name)', () => {
    // `deriveProfileUsername('テスト')` keeps \p{L}: it is NOT canonical, so
    // the claim would silently never happen. The fallback must be canonical.
    for (let i = 0; i < 20; i += 1) {
      const got = canonicalizeHandle('テスト');
      expect(handleIsCanonical(got)).toBe(true);
      expect(got).toMatch(/^entei_[a-z0-9]{4}$/);
      // `entei_xxxx` is 10 bytes, so the fallback always fits the 24-byte cap.
      expect(got.length).toBeLessThanOrEqual(FREENET_HANDLE_MAX_BYTES);
    }
    for (const bad of ['', '.', '_', '---', '@yosia', 'Yosiakefas']) {
      expect(handleIsCanonical(canonicalizeHandle(bad))).toBe(true);
    }
  });

  it('leaves a realistic 13-byte slug from a derived display name untouched', () => {
    // `deriveProfileUsername('Yoshia Kefasu')` → `yoshia_kefasu` (13 bytes),
    // which is inside the 24-byte cap, so it must NOT be cut.
    expect(canonicalizeHandle('yoshia_kefasu')).toBe('yoshia_kefasu');
    // 25 bytes is over: the cut must land exactly on the cap.
    expect(canonicalizeHandle('k'.repeat(25))).toBe('k'.repeat(24));
  });
});

/* ------------------------------------------------------------------------ */
/* Claim / release flows                                                    */
/* ------------------------------------------------------------------------ */

interface Harness {
  deps: HandleFlowDeps;
  calls: string[];
  signed: Array<{ kind: 'claim' | 'release'; handle: string }>;
  published: FreenetHandleState[];
  putCalls: Array<{ instanceId: string; parameters: number[] }>;
  traces: Array<{ event: string; data?: Record<string, unknown> }>;
}

function harness(overrides: Partial<HandleFlowDeps> = {}): Harness {
  const calls: string[] = [];
  const signed: Array<{ kind: 'claim' | 'release'; handle: string }> = [];
  const published: FreenetHandleState[] = [];
  const putCalls: Array<{ instanceId: string; parameters: number[] }> = [];
  const traces: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const deps: HandleFlowDeps = {
    instanceIdFor: async () => INSTANCE,
    ownOwnerId: async () => OWNER,
    signClaim: async (handle) => {
      signed.push({ kind: 'claim', handle });
      return state({ handle, owner: OWNER });
    },
    signRelease: async (handle) => {
      signed.push({ kind: 'release', handle });
      return state({ handle, owner: OWNER, released: true });
    },
    contractWasm: async () => [0x00, 0x61, 0x73, 0x6d],
    getState: async () => null,
    putInstance: async (instanceId, _wasm, parameters) => {
      putCalls.push({ instanceId, parameters });
      calls.push('put');
      return true;
    },
    publishState: async (_instanceId, next) => {
      published.push(next);
      calls.push('publish');
      return true;
    },
    trace: (event, data) => {
      traces.push({ event, data });
    },
    now: () => 1_730_000_000_000,
    ...overrides,
  };
  return { deps, calls, signed, published, putCalls, traces };
}

describe('claimHandleWith', () => {
  it('hosts an unseen instance, signs and publishes the claim', async () => {
    const h = harness();
    const outcome = await claimHandleWith(HANDLE, h.deps);
    expect(outcome.status).toBe('claimed');
    expect(h.calls).toEqual(['put', 'publish']);
    // The PUT carried the HANDLE as parameters (the uniqueness key).
    expect(new TextDecoder().decode(Uint8Array.from(h.putCalls[0]!.parameters))).toBe(HANDLE);
    expect(h.signed).toEqual([{ kind: 'claim', handle: HANDLE }]);
    expect(h.published[0]?.owner).toBe(OWNER);
    expect(h.published[0]?.released).toBe(false);
  });

  it('reports already-own active claim as claimed without signing or writing', async () => {
    // Re-claiming your own handle (e.g. after an offline failure) must be a
    // pure no-op: the contract refuses a re-claim with a new claimed_at, so
    // sending one would look like a failure.
    const own = state({ owner: OWNER });
    const h = harness({
      getState: async () => own,
    });
    const outcome = await claimHandleWith(HANDLE, h.deps);
    expect(outcome).toEqual({ status: 'claimed', owner: OWNER, state: own });
    // No put/publish, and the no-op is traced rather than silent.
    expect(h.calls).toEqual([]);
    expect(h.traces.map((t) => t.event)).toEqual(['freenet_handle_already_owned']);
    expect(h.signed).toHaveLength(0);
    expect(h.published).toHaveLength(0);
  });

  it('reports a handle held by another identity as taken without signing', async () => {
    const h = harness({
      getState: async () => state({ owner: OTHER_OWNER }),
    });
    const outcome = await claimHandleWith(HANDLE, h.deps);
    expect(outcome).toEqual({ status: 'taken', owner: OTHER_OWNER });
    expect(h.signed).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it('lets anyone claim a released handle', async () => {
    const h = harness({
      // The stored state belongs to someone else, but it was released.
      getState: async () => state({ owner: OTHER_OWNER, released: true }),
    });
    const outcome = await claimHandleWith(HANDLE, h.deps);
    expect(outcome.status).toBe('claimed');
    expect(h.published[0]?.owner).toBe(OWNER);
  });

  it('reports taken when the update is refused because someone else won the race', async () => {
    let reads = 0;
    const h = harness({
      getState: async () => {
        reads += 1;
        // 1st read: free; after the refused update: held by someone else.
        return reads === 1 ? null : state({ owner: OTHER_OWNER });
      },
      publishState: async () => false,
    });
    const outcome = await claimHandleWith(HANDLE, h.deps);
    expect(outcome).toEqual({ status: 'taken', owner: OTHER_OWNER });
  });

  it('fails soft when the identity is locked, the WASM missing or the PUT refused', async () => {
    expect(
      (await claimHandleWith(HANDLE, harness({ signClaim: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await claimHandleWith(HANDLE, harness({ contractWasm: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await claimHandleWith(HANDLE, harness({ putInstance: async () => false }).deps)).status,
    ).toBe('failed');
    expect(
      (await claimHandleWith(HANDLE, harness({ publishState: async () => false }).deps)).status,
    ).toBe('failed');
  });

  it('refuses a non-canonical handle without touching anything, and traces the skip', async () => {
    const h = harness();
    expect(await claimHandleWith('@Yosiakefas', h.deps)).toEqual({
      status: 'failed',
      reason: 'non-canonical',
    });
    // Only the skip trace fired: nothing was signed, read or written.
    expect(h.calls).toEqual([]);
    expect(h.traces.map((t) => t.event)).toEqual(['freenet_handle_claim_skipped']);
    expect(h.signed).toHaveLength(0);
  });
});

describe('releaseHandleWith', () => {
  it('publishes a signed release for the current owner', async () => {
    const h = harness({ getState: async () => state({ owner: OWNER }) });
    const outcome = await releaseHandleWith(HANDLE, h.deps);
    expect(outcome).toEqual({ status: 'released' });
    expect(h.signed).toEqual([{ kind: 'release', handle: HANDLE }]);
    expect(h.published[0]?.released).toBe(true);
    expect(h.published[0]?.owner).toBe(OWNER);
  });

  it('refuses to release someone else\'s handle without signing', async () => {
    const h = harness({ getState: async () => state({ owner: OTHER_OWNER }) });
    const outcome = await releaseHandleWith(HANDLE, h.deps);
    expect(outcome).toEqual({ status: 'not-owner', owner: OTHER_OWNER });
    expect(h.signed).toHaveLength(0);
    expect(h.published).toHaveLength(0);
  });

  it('refuses to release a handle nobody holds (released or unclaimed)', async () => {
    const released = harness({
      getState: async () => state({ owner: OWNER, released: true }),
    });
    expect((await releaseHandleWith(HANDLE, released.deps)).status).toBe('failed');
    const unclaimed = harness();
    expect((await releaseHandleWith(HANDLE, unclaimed.deps)).status).toBe('failed');
    expect(released.signed).toHaveLength(0);
    expect(unclaimed.signed).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------------ */
/* WS client                                                                */
/* ------------------------------------------------------------------------ */

describe('FreenetHandleClient', () => {
  let clients: FreenetHandleClient[] = [];

  afterEach(() => {
    for (const c of clients) c.disconnect();
    clients = [];
  });

  function build(
    stateValue: unknown,
    options: { open?: boolean; putOk?: boolean; getOk?: boolean; updateOk?: boolean } = {},
  ) {
    const gets: string[] = [];
    let puts = 0;
    let updates = 0;
    const factory = (_url: string, handler: { onOpen: () => void }) => {
      if (options.open !== false) handler.onOpen();
      return {
        get: async () => {
          gets.push('get');
          if (options.getOk === false) throw new Error('get refused');
          return { state: encode(stateValue) };
        },
        put: async () => {
          puts += 1;
          if (options.putOk === false) throw new Error('put refused');
          return {};
        },
        update: async () => {
          updates += 1;
          if (options.updateOk === false) throw new Error('update refused');
          return { summary: [] };
        },
        disconnect: async () => undefined,
      } as unknown as FreenetHandleConnection;
    };
    const client = new FreenetHandleClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory as never,
    });
    clients.push(client);
    return { client, gets, puts: () => puts, updates: () => updates };
  }

  it('reads a stored handle state', async () => {
    const { client } = build(state());
    expect(await client.getHandleState(INSTANCE)).toEqual(state());
  });

  it('returns null for an unclaimed or unreachable instance', async () => {
    expect(await build(null).client.getHandleState(INSTANCE)).toBeNull();
    const broken = new FreenetHandleClient({
      createConnection: (() => {
        throw new Error('connection refused');
      }) as never,
    });
    clients.push(broken);
    expect(await broken.getHandleState(INSTANCE)).toBeNull();
  });

  it('hosts an instance with a PUT carrying the parameters', async () => {
    const { client, puts } = build(null);
    const parameters = Array.from(new TextEncoder().encode(HANDLE));
    expect(await client.putHandleInstance(INSTANCE, [0, 97, 115, 109], parameters)).toBe(true);
    expect(puts()).toBe(1);
  });

  it('hands the node a PutRequest the FlatBuffers serializer can encode', async () => {
    // Regression: the container's `data` must be a real `ContractCodeT` and
    // `relatedContracts` must be a `RelatedContractsT`; otherwise
    // `FreenetWsApi.put` throws while packing the request and never sends it.
    const captured: unknown[] = [];
    const factory = (_url: string, handler: { onOpen: () => void }) => {
      handler.onOpen();
      return {
        get: async () => ({ state: encode(null) }),
        put: async (request: unknown) => {
          captured.push(request);
          return {};
        },
        update: async () => ({ summary: [] }),
        disconnect: async () => undefined,
      } as unknown as FreenetHandleConnection;
    };
    const client = new FreenetHandleClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory as never,
    });
    clients.push(client);
    const wasm = [0x00, 0x61, 0x73, 0x6d];
    const parameters = Array.from(new TextEncoder().encode(HANDLE));
    expect(await client.putHandleInstance(INSTANCE, wasm, parameters)).toBe(true);
    expect(captured).toHaveLength(1);
    expect(packPutRequest(captured[0]).byteLength).toBeGreaterThan(wasm.length);
  });

  it('publishes a signed state as one delta update', async () => {
    const { client, updates } = build(null);
    expect(await client.publishHandleState(INSTANCE, state())).toBe(true);
    expect(updates()).toBe(1);
  });

  it('reports a refused PUT/UPDATE instead of throwing', async () => {
    // A PUT whose response never arrives is verified by GET: a hosted instance
    // answers, so a slow PutResponse still counts as hosted.
    expect(
      await build(null, { putOk: false }).client.putHandleInstance(INSTANCE, [0], [65]),
    ).toBe(true);
    // Only when the follow-up GET also fails is the PUT reported as failed.
    expect(
      await build(null, { putOk: false, getOk: false }).client.putHandleInstance(
        INSTANCE,
        [0],
        [65],
      ),
    ).toBe(false);
    expect(
      await build(null, { updateOk: false }).client.publishHandleState(INSTANCE, state()),
    ).toBe(false);
  });

  it('refuses a request whose instance id is not a contract id', async () => {
    const { client } = build(null);
    expect(await client.getHandleState('not a contract id')).toBeNull();
    expect(await client.putHandleInstance('not a contract id', [0], [65])).toBe(false);
    expect(await client.publishHandleState('not a contract id', state())).toBe(false);
  });

  it('serializes GETs on one socket', async () => {
    const { client, gets } = build(state());
    const [a, b] = await Promise.all([
      client.getHandleState(INSTANCE),
      client.getHandleState(INSTANCE),
    ]);
    expect(a).toEqual(state());
    expect(b).toEqual(state());
    expect(gets).toHaveLength(2);
  });
});

describe('flow-start owner is the sign guard (no re-read before signing)', () => {
  it('passes the owner resolved at flow start even if the identity switches mid-flow', async () => {
    // Claim: first owner read wins; a later read returns a different identity.
    let claimOwnerCalls = 0;
    const claimExpected: string[] = [];
    const claimHarness = harness({
      ownOwnerId: async () => {
        claimOwnerCalls += 1;
        return claimOwnerCalls === 1 ? OWNER : 'switched-identity-id';
      },
      signClaim: async (handle, _claimedAt, expectedAuthorId) => {
        claimExpected.push(expectedAuthorId);
        return state({ handle, owner: OWNER });
      },
    });
    await claimHandleWith(HANDLE, claimHarness.deps);
    expect(claimExpected).toEqual([OWNER]);

    // Release: same guard with its own flow-start owner read.
    let releaseOwnerCalls = 0;
    const releaseExpected: string[] = [];
    const releaseHarness = harness({
      ownOwnerId: async () => {
        releaseOwnerCalls += 1;
        return releaseOwnerCalls === 1 ? OWNER : 'switched-identity-id';
      },
      getState: async () => state({ handle: HANDLE, owner: OWNER }),
      signRelease: async (handle, _claimedAt, expectedAuthorId) => {
        releaseExpected.push(expectedAuthorId);
        return state({ handle, owner: OWNER, released: true });
      },
    });
    await releaseHandleWith(HANDLE, releaseHarness.deps);
    expect(releaseExpected).toEqual([OWNER]);
  });
});

/* ------------------------------------------------------------------------ */
/* Rename: claim new FIRST, release old only after the claim is confirmed   */
/* ------------------------------------------------------------------------ */

import { renameFreenetHandle } from '@/features/timeline/freenet-handle-runtime';

describe('renameFreenetHandle', () => {
  const OLD_HANDLE = 'oldname';
  const NEW_HANDLE = 'newname';
  const OLD_INSTANCE = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
  const NEW_INSTANCE = '9HkQx6mKfJ4xN8vT2wYb3pR5sL7cD1eF6gU0aZiXoPtM';

  function renameHarness(
    options: {
      oldState?: FreenetHandleState | null;
      newState?: FreenetHandleState | null;
      claimPublishOk?: boolean;
      releasePublishOk?: boolean;
    } = {},
  ) {
    const states = new Map<string, FreenetHandleState | null>([
      [
        OLD_INSTANCE,
        options.oldState === undefined
          ? state({ handle: OLD_HANDLE, owner: OWNER })
          : options.oldState,
      ],
      [NEW_INSTANCE, options.newState === undefined ? null : options.newState],
    ]);
    const calls: string[] = [];
    const signed: Array<{
      kind: 'claim' | 'release';
      handle: string;
      expectedAuthorId: string;
    }> = [];
    const published: Array<{ instanceId: string; state: FreenetHandleState }> = [];
    const deps: HandleFlowDeps = {
      instanceIdFor: async (handle) =>
        handle === OLD_HANDLE ? OLD_INSTANCE : handle === NEW_HANDLE ? NEW_INSTANCE : null,
      ownOwnerId: async () => OWNER,
      signClaim: async (handle, _claimedAt, expectedAuthorId) => {
        signed.push({ kind: 'claim', handle, expectedAuthorId });
        return state({ handle, owner: OWNER });
      },
      signRelease: async (handle, _claimedAt, expectedAuthorId) => {
        signed.push({ kind: 'release', handle, expectedAuthorId });
        return state({ handle, owner: OWNER, released: true });
      },
      contractWasm: async () => [0x00, 0x61, 0x73, 0x6d],
      getState: async (instanceId) => states.get(instanceId) ?? null,
      putInstance: async (instanceId) => {
        calls.push(`put:${instanceId}`);
        return true;
      },
      publishState: async (instanceId, next) => {
        calls.push(`publish:${instanceId}`);
        if (instanceId === NEW_INSTANCE && options.claimPublishOk === false) return false;
        if (instanceId === OLD_INSTANCE && options.releasePublishOk === false) return false;
        published.push({ instanceId, state: next });
        states.set(instanceId, next);
        return true;
      },
      trace: () => undefined,
      now: () => 1_730_000_000_000,
    };
    return { deps, calls, signed, published };
  }

  it('claims the new handle first, then releases the old handle', async () => {
    const h = renameHarness();
    const outcome = await renameFreenetHandle(OLD_HANDLE, NEW_HANDLE, OWNER, h.deps);
    expect(outcome).toEqual({
      status: 'renamed',
      previousHandle: OLD_HANDLE,
      handle: NEW_HANDLE,
      owner: OWNER,
    });
    // New claim (put + publish) must land BEFORE the old release publish.
    expect(h.calls).toEqual([
      `put:${NEW_INSTANCE}`,
      `publish:${NEW_INSTANCE}`,
      `publish:${OLD_INSTANCE}`,
    ]);
    expect(h.published[0]?.state.handle).toBe(NEW_HANDLE);
    expect(h.published[0]?.state.released).toBe(false);
    expect(h.published[1]?.state.handle).toBe(OLD_HANDLE);
    expect(h.published[1]?.state.released).toBe(true);
    // The flow-start authorId is the expected-author sign guard for both steps.
    expect(h.signed).toEqual([
      { kind: 'claim', handle: NEW_HANDLE, expectedAuthorId: OWNER },
      { kind: 'release', handle: OLD_HANDLE, expectedAuthorId: OWNER },
    ]);
  });

  it('NEVER releases the old handle when the new claim is taken', async () => {
    const h = renameHarness({
      newState: state({ handle: NEW_HANDLE, owner: OTHER_OWNER }),
    });
    const outcome = await renameFreenetHandle(OLD_HANDLE, NEW_HANDLE, OWNER, h.deps);
    expect(outcome).toEqual({ status: 'taken', owner: OTHER_OWNER });
    expect(h.calls).toEqual([]);
    expect(h.published).toHaveLength(0);
    expect(h.signed).toHaveLength(0);
  });

  it('NEVER releases the old handle when the new claim publish fails', async () => {
    const h = renameHarness({ claimPublishOk: false });
    const outcome = await renameFreenetHandle(OLD_HANDLE, NEW_HANDLE, OWNER, h.deps);
    expect(outcome).toEqual({
      status: 'failed',
      reason: 'claim-update-failed',
      previousHandlePreserved: true,
    });
    // Only the new-handle publish was attempted; the old handle is untouched.
    expect(h.calls).toEqual([`put:${NEW_INSTANCE}`, `publish:${NEW_INSTANCE}`]);
    expect(h.signed.some((entry) => entry.kind === 'release')).toBe(false);
  });

  it('reports partial success (claimedHandle) when the old release fails after the new claim landed', async () => {
    const h = renameHarness({ releasePublishOk: false });
    const outcome = await renameFreenetHandle(OLD_HANDLE, NEW_HANDLE, OWNER, h.deps);
    expect(outcome).toEqual({
      status: 'failed',
      reason: 'release-update-failed',
      previousHandlePreserved: true,
      claimedHandle: NEW_HANDLE,
    });
    expect(h.calls).toEqual([
      `put:${NEW_INSTANCE}`,
      `publish:${NEW_INSTANCE}`,
      `publish:${OLD_INSTANCE}`,
    ]);
  });

  it('refuses non-canonical or identical handles without touching the network', async () => {
    const h = renameHarness();
    expect(await renameFreenetHandle('@Bad', NEW_HANDLE, OWNER, h.deps)).toEqual({
      status: 'failed',
      reason: 'non-canonical',
      previousHandlePreserved: true,
    });
    expect(await renameFreenetHandle(OLD_HANDLE, OLD_HANDLE, OWNER, h.deps)).toEqual({
      status: 'failed',
      reason: 'same-handle',
      previousHandlePreserved: true,
    });
    expect(h.calls).toEqual([]);
    expect(h.signed).toHaveLength(0);
  });
});
