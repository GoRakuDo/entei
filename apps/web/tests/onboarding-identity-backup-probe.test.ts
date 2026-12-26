/**
 * `probeIdentityBackup` — the three-way fresh-device backup probe.
 * ---------------------------------------------------------------------------
 * The audit hole: the old fail-soft read returned `null` both for "no backup
 * was published" and "the node could not be reached", so onboarding treated a
 * transient failure as "no backup" and created a SECOND identity. This suite
 * pins the three outcomes:
 *   - a stored state            → `found`
 *   - an empty state            → `missing`
 *   - contract not found        → `missing`
 *   - corrupt state             → `failed` (never `missing`)
 *   - GET error while connected → `failed`
 *   - socket close / unreachable → `failed`
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';

type ProbeMode = 'found' | 'empty' | 'corrupt' | 'not-found' | 'get-error' | 'offline';
const apiState = vi.hoisted(() => ({ mode: 'empty' as ProbeMode }));

vi.mock('@freenetorg/freenet-stdlib', () => {
  class FakeContractKey {
    private readonly raw: Uint8Array;

    constructor(bytes: Uint8Array) {
      this.raw = bytes;
    }

    static fromInstanceId(spec: string): FakeContractKey {
      return new FakeContractKey(new TextEncoder().encode(spec));
    }

    bytes(): Uint8Array {
      return this.raw;
    }
  }

  class FakeWsApi {
    private readonly handler: {
      onOpen?: () => void;
      onClose?: (code: number, reason: string) => void;
    };

    constructor(_url: URL, handler: never) {
      this.handler = handler as {
        onOpen?: () => void;
        onClose?: (code: number, reason: string) => void;
      };
      queueMicrotask(() => {
        if (apiState.mode === 'offline') {
          this.handler.onClose?.(1006, 'offline');
          return;
        }
        this.handler.onOpen?.();
      });
    }

    async get() {
      if (apiState.mode === 'not-found') throw new Error('Contract not found');
      if (apiState.mode === 'get-error') throw new Error('host error: timeout');
      if (apiState.mode === 'corrupt') {
        // A payload that exists but cannot be parsed as a backup state.
        return { state: Array.from(new TextEncoder().encode('{"owner":')) };
      }
      if (apiState.mode === 'found') {
        const state = {
          owner: 'OWNER',
          pubkey: 'aa'.repeat(38),
          sig: 'bb'.repeat(70),
          blob: 'aGVsbG8=',
          version: 1,
          updated_at: 1730000000000,
        };
        return { state: Array.from(new TextEncoder().encode(JSON.stringify(state))) };
      }
      return { state: [] };
    }

    async put() {
      return { key: { encode: () => '' } };
    }

    async update() {
      return {};
    }

    async disconnect() {
      return {};
    }
  }

  class GetRequest {
    constructor(
      public key: unknown,
      public subscribe: boolean,
    ) {}
  }

  class PutRequest {}
  class UpdateRequest {}
  class DisconnectRequest {}
  class DeltaUpdate {}
  class UpdateData {}
  class ContractContainer {}
  class WasmContractV1 {}

  return {
    ContractContainer,
    ContractKey: FakeContractKey,
    ContractType: { WasmContractV1: 0 },
    DeltaUpdate,
    DisconnectRequest,
    FreenetWsApi: FakeWsApi,
    GetRequest,
    PutRequest,
    UpdateData,
    UpdateDataType: { DeltaUpdate: 0 },
    UpdateRequest,
    WasmContractV1,
  };
});

/** A canonical base58 instance id (the shape the backup contract uses). */
const INSTANCE_ID = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';

const runtime = vi.hoisted(() => ({
  available: true,
  instanceId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C' as string | null,
}));
vi.mock('@/features/timeline/freenet-identity-backup-runtime', () => ({
  identityBackupRuntimeAvailable: () => runtime.available,
  identityBackupInstanceId: async () => runtime.instanceId,
}));

import { probeIdentityBackup } from '@/features/onboarding/identity-backup-probe';
import { resetTraceState } from '@/features/trace/trace-logger';

beforeEach(() => {
  apiState.mode = 'empty';
  runtime.available = true;
  runtime.instanceId = INSTANCE_ID;
  resetTraceState();
});

afterEach(() => {
  resetTraceState();
});

describe('probeIdentityBackup', () => {
  it('reports found when a backup state is stored', async () => {
    apiState.mode = 'found';
    const result = await probeIdentityBackup('80351110224678912');
    expect(result.status).toBe('found');
    if (result.status === 'found') expect(result.state.blob).toBe('aGVsbG8=');
  });

  it('reports missing when the contract has no state yet', async () => {
    apiState.mode = 'empty';
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'missing' });
  });

  it('reports failed (not missing) when the stored state is corrupt', async () => {
    apiState.mode = 'corrupt';
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'failed' });
  });

  it('reports missing when the contract is not found', async () => {
    apiState.mode = 'not-found';
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'missing' });
  });

  it('reports failed when the GET errors even though the socket is open', async () => {
    apiState.mode = 'get-error';
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'failed' });
  });

  it('reports failed when the node cannot be reached', async () => {
    apiState.mode = 'offline';
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'failed' });
  });

  it('reports failed when the instance id cannot be derived or the runtime is unavailable', async () => {
    runtime.instanceId = null;
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'failed' });
    runtime.instanceId = INSTANCE_ID;
    runtime.available = false;
    expect(await probeIdentityBackup('80351110224678912')).toEqual({ status: 'failed' });
  });
});
