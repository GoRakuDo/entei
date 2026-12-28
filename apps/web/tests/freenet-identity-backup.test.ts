/**
 * Tests for the Freenet identity backup layer (Discord-keyed encrypted identity
 * blob). No Rust process and no node is started: the pure rules and the
 * publish/restore flows are driven through injected ports, and the WS client
 * through a scripted connection.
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
  FREENET_DISCORD_ID_MAX_BYTES,
  FREENET_IDENTITY_BACKUP_MAX_BLOB_B64_BYTES,
  FreenetIdentityBackupClient,
  discordIdIsCanonical,
  identityBlobAuthorId,
  parseFreenetIdentityBackupState,
  parseFreenetIdentityBackupStateBytes,
  publishIdentityBackupWith,
  restoreIdentityBackupWith,
  type FreenetIdentityBackupConnection,
  type FreenetIdentityBackupState,
  type IdentityBackupFlowDeps,
  type IdentityBackupRestoreDeps,
} from '@/features/timeline/freenet-identity-backup';
import {
  DISCORD_USER_ID_STORAGE_KEY,
  bindDiscordUserIdToAuthor,
  hasLegacyUnboundDiscordUserId,
  normalizeDiscordUserId,
  readDiscordUserBinding,
  readDiscordUserId,
  resolveDiscordBindingForSignIn,
  saveDiscordUserId,
} from '@/features/onboarding/discord-user-id';
import {
  LOCAL_ONLY_BACKUP_STORAGE_KEY,
  isLocalOnlyBackupBlocked,
  markLocalOnlyBackupBlocked,
} from '@/features/onboarding/identity-backup-policy';

const DISCORD = '80351110224678912';
const INSTANCE = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
const OWNER = '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';
const OTHER_OWNER = 'ETCxYCQ85bbyYfVXtMfqnyg9YcLKky8SeCAJBJvNj2t1';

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

/** A fake encrypted identity blob whose header names `author_id`. */
function blobFor(authorId: string = OWNER): string {
  return btoa(JSON.stringify({ version: 1, author_id: authorId, ciphertext: '00' }));
}

function backupState(
  overrides: Partial<FreenetIdentityBackupState> = {},
): FreenetIdentityBackupState {
  return {
    owner: OWNER,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    blob: blobFor(),
    version: 1,
    updated_at: 1_730_000_000_000,
    ...overrides,
  };
}

function encode(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

/* ------------------------------------------------------------------------ */
/* Pure rules                                                               */
/* ------------------------------------------------------------------------ */

describe('discordIdIsCanonical', () => {
  it('pins the contract cap at 32 bytes and requires digits with no leading zero', () => {
    expect(FREENET_DISCORD_ID_MAX_BYTES).toBe(32);
    expect(discordIdIsCanonical('1')).toBe(true);
    expect(discordIdIsCanonical(DISCORD)).toBe(true);
    expect(discordIdIsCanonical('9'.repeat(32))).toBe(true);
    expect(discordIdIsCanonical('9'.repeat(33))).toBe(false);
    for (const bad of ['', '0', '080351110224678912', '8035abc', ' 8035', '8035-1110', '日本語']) {
      expect(discordIdIsCanonical(bad)).toBe(false);
    }
  });
});

describe('discord user id storage', () => {
  afterEach(() => {
    localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
    localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
  });

  it('normalizes and stores a 1:1 binding record { authorId, discordId }', () => {
    expect(normalizeDiscordUserId(' 8035-1110 2246 78912 ')).toBe('80351110224678912');
    expect(normalizeDiscordUserId('00080351110224678912')).toBe('80351110224678912');
    expect(saveDiscordUserId(' 80351110224678912 ', OTHER_OWNER)).toBe(DISCORD);
    expect(readDiscordUserBinding()).toEqual({ authorId: OTHER_OWNER, discordId: DISCORD });
    expect(readDiscordUserId(OTHER_OWNER)).toBe(DISCORD);
    // Another identity cannot read or overwrite this binding.
    expect(readDiscordUserId(OWNER)).toBeNull();
    expect(saveDiscordUserId('80351110224678912', OWNER)).toBeNull();
  });

  it('refuses to store a non-canonical id and reads corrupt values as null', () => {
    expect(saveDiscordUserId('not-a-snowflake', OWNER)).toBeNull();
    expect(localStorage.getItem(DISCORD_USER_ID_STORAGE_KEY)).toBeNull();
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, 'abc');
    expect(readDiscordUserId()).toBeNull();
  });

  it('reads legacy raw only when the authorId is confirmed (and migrates on bind)', () => {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, '080351110224678912');
    expect(hasLegacyUnboundDiscordUserId()).toBe(true);
    // Without a confirmed authorId it is not a trusted binding.
    expect(readDiscordUserBinding()).toBeNull();
    expect(saveDiscordUserId(DISCORD, null)).toBeNull();
    // No-arg display read still normalizes the raw value.
    expect(readDiscordUserId()).toBe(DISCORD);
    // Confirmed authorId: readable and migrates to a bound record.
    expect(readDiscordUserId(OWNER)).toBe(DISCORD);
    expect(bindDiscordUserIdToAuthor(OWNER)).toEqual({ authorId: OWNER, discordId: DISCORD });
    expect(hasLegacyUnboundDiscordUserId()).toBe(false);
    expect(readDiscordUserBinding()).toEqual({ authorId: OWNER, discordId: DISCORD });
  });

  it('rejects a Discord sign-in that conflicts with an existing identity binding', () => {
    saveDiscordUserId(DISCORD, OWNER);
    expect(
      resolveDiscordBindingForSignIn('111111111111111111', {
        exists: true,
        authorId: OWNER,
      }),
    ).toEqual({
      status: 'mismatch',
      boundDiscordId: DISCORD,
      authorId: OWNER,
    });
    // Binding untouched.
    expect(readDiscordUserBinding()).toEqual({ authorId: OWNER, discordId: DISCORD });

    // Same Discord id for the same identity is accepted.
    expect(
      resolveDiscordBindingForSignIn(DISCORD, { exists: true, authorId: OWNER }),
    ).toEqual({ status: 'ok', discordId: DISCORD, authorId: OWNER });
  });

  it('keeps a pending sign-in on a fresh device and attaches it to the created identity', () => {
    expect(
      resolveDiscordBindingForSignIn(DISCORD, { exists: false, authorId: null }),
    ).toEqual({ status: 'ok', discordId: DISCORD, authorId: null });
    expect(readDiscordUserBinding()).toEqual({ authorId: null, discordId: DISCORD });
    expect(bindDiscordUserIdToAuthor(OWNER)).toEqual({ authorId: OWNER, discordId: DISCORD });
  });

  it('lets a fresh device replace a pending Discord sign-in before any identity exists', () => {
    saveDiscordUserId(DISCORD, null);
    const next = '111111111111111111';
    expect(
      resolveDiscordBindingForSignIn(next, { exists: false, authorId: null }),
    ).toEqual({ status: 'ok', discordId: next, authorId: null });
    expect(readDiscordUserBinding()).toEqual({ authorId: null, discordId: next });

    // Once an identity exists, a different Discord id is still blocked.
    saveDiscordUserId(DISCORD, null);
    expect(
      resolveDiscordBindingForSignIn(next, { exists: true, authorId: OWNER }),
    ).toEqual({ status: 'mismatch', boundDiscordId: DISCORD, authorId: null });
  });
});

describe('parseFreenetIdentityBackupState', () => {
  it('parses a well-formed wire state', () => {
    expect(parseFreenetIdentityBackupState(backupState())).toEqual(backupState());
  });

  it('drops anything the contract would refuse (fail-closed)', () => {
    expect(parseFreenetIdentityBackupState(null)).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), owner: '' })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), owner: 'x'.repeat(65) })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), pubkey: 'AA'.repeat(38) })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), sig: '' })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), blob: '' })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), blob: 'not base64!!' })).toBeNull();
    expect(
      parseFreenetIdentityBackupState({
        ...backupState(),
        blob: 'A'.repeat(FREENET_IDENTITY_BACKUP_MAX_BLOB_B64_BYTES + 4),
      }),
    ).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), version: 0 })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), version: 1.5 })).toBeNull();
    expect(parseFreenetIdentityBackupState({ ...backupState(), updated_at: 'now' })).toBeNull();
  });

  it('reads empty bytes and null as "no backup yet"', () => {
    expect(parseFreenetIdentityBackupStateBytes([])).toBeNull();
    expect(parseFreenetIdentityBackupStateBytes(encode(null))).toBeNull();
    expect(parseFreenetIdentityBackupStateBytes(encode(backupState()))).toEqual(backupState());
  });
});

describe('identityBlobAuthorId', () => {
  it('reads author_id from the encrypted identity header', () => {
    expect(identityBlobAuthorId(blobFor(OWNER))).toBe(OWNER);
  });

  it('returns null for non-base64 or non-identity JSON', () => {
    expect(identityBlobAuthorId('not base64!!')).toBeNull();
    expect(identityBlobAuthorId(btoa('not json'))).toBeNull();
    expect(identityBlobAuthorId(btoa(JSON.stringify({ version: 1 })))).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Publish flow                                                             */
/* ------------------------------------------------------------------------ */

interface PublishHarness {
  deps: IdentityBackupFlowDeps;
  calls: string[];
  signed: Array<{ discordId: string; blob: string; version: number; updatedAt: number }>;
}

function publishDeps(
  current: FreenetIdentityBackupState | null,
  overrides: Partial<IdentityBackupFlowDeps> = {},
): PublishHarness {
  const calls: string[] = [];
  const signed: PublishHarness['signed'] = [];
  const deps: IdentityBackupFlowDeps = {
    instanceIdFor: async () => {
      calls.push('instanceId');
      return INSTANCE;
    },
    ownOwnerId: async () => {
      calls.push('owner');
      return OWNER;
    },
    exportBlob: async () => {
      calls.push('export');
      return blobFor();
    },
    signBackup: async (discordId, blob, version, updatedAt) => {
      calls.push(`sign:${version}`);
      signed.push({ discordId, blob, version, updatedAt });
      return backupState({ blob, version, updated_at: updatedAt });
    },
    contractWasm: async () => {
      calls.push('wasm');
      return [0, 97, 115, 109];
    },
    getState: async () => {
      calls.push('get');
      return current;
    },
    putInstance: async () => {
      calls.push('put');
      return true;
    },
    publishState: async () => {
      calls.push('publish');
      return true;
    },
    trace: () => {},
    now: () => 1_730_000_000_123,
    ...overrides,
  };
  return { deps, calls, signed };
}

describe('publishIdentityBackupWith', () => {
  it('publishes a fresh backup: GET → PUT (wasm) → sign v1 → UPDATE', async () => {
    const { deps, calls, signed } = publishDeps(null);
    const outcome = await publishIdentityBackupWith(DISCORD, deps);
    expect(outcome).toEqual({ status: 'published', owner: OWNER, version: 1 });
    expect(calls).toEqual(['instanceId', 'owner', 'export', 'get', 'sign:1', 'wasm', 'put', 'publish']);
    expect(signed[0]).toEqual({
      discordId: DISCORD,
      blob: blobFor(),
      version: 1,
      updatedAt: 1_730_000_000_123,
    });
  });

  it('skips when the stored backup already holds our identical blob', async () => {
    const { deps, calls, signed } = publishDeps(backupState());
    const outcome = await publishIdentityBackupWith(DISCORD, deps);
    expect(outcome).toEqual({ status: 'unchanged', owner: OWNER, version: 1 });
    expect(signed).toHaveLength(0);
    expect(calls).not.toContain('publish');
    expect(calls).not.toContain('put');
  });

  it('publishes version + 1 when our blob changed, without a PUT', async () => {
    const { deps, calls, signed } = publishDeps(
      backupState({ blob: blobFor(), version: 3 }),
    );
    // Force the exported blob to differ from the stored one.
    const original = deps.exportBlob;
    deps.exportBlob = async () => {
      void original;
      return btoa(JSON.stringify({ version: 1, author_id: OWNER, ciphertext: 'ff' }));
    };
    const outcome = await publishIdentityBackupWith(DISCORD, deps);
    expect(outcome).toEqual({ status: 'published', owner: OWNER, version: 4 });
    expect(signed[0]?.version).toBe(4);
    expect(calls).not.toContain('put');
    expect(calls).toContain('publish');
  });

  it('migrates a legacy unbound raw Discord id to the confirmed owner and publishes', async () => {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, DISCORD);
    try {
      const { deps, calls, signed } = publishDeps(null);
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'published', owner: OWNER, version: 1 });
      expect(readDiscordUserBinding()).toEqual({ authorId: OWNER, discordId: DISCORD });
      expect(hasLegacyUnboundDiscordUserId()).toBe(false);
      expect(signed).toHaveLength(1);
      expect(calls).toContain('publish');
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
      localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
    }
  });

  it('fails closed for a legacy unbound Discord id when no owner can be confirmed', async () => {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, DISCORD);
    try {
      const { deps, calls } = publishDeps(null, { ownOwnerId: async () => null });
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'failed', reason: 'unbound-discord' });
      expect(calls).not.toContain('publish');
      expect(hasLegacyUnboundDiscordUserId()).toBe(true);
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
    }
  });

  it('returns published when publishState already succeeded even if the binding changes afterwards', async () => {
    saveDiscordUserId(DISCORD, OWNER);
    try {
      const { deps } = publishDeps(null, {
        publishState: async () => {
          localStorage.setItem(
            DISCORD_USER_ID_STORAGE_KEY,
            JSON.stringify({ authorId: OTHER_OWNER, discordId: DISCORD }),
          );
          return true;
        },
      });
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'published', owner: OWNER, version: 1 });
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
      localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
    }
  });

  it('returns foreign-owner explicitly and marks local-only when bound (no retries over another slot)', async () => {
    saveDiscordUserId(DISCORD, OWNER);
    try {
      const { deps, calls, signed } = publishDeps(backupState({ owner: OTHER_OWNER }));
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'foreign-owner', owner: OTHER_OWNER });
      expect(signed).toHaveLength(0);
      expect(calls).not.toContain('publish');
      expect(isLocalOnlyBackupBlocked({ authorId: OWNER, discordId: DISCORD })).toBe(true);
      // Subsequent retries are skipped before any GET.
      const retry = publishDeps(null);
      expect(await publishIdentityBackupWith(DISCORD, retry.deps)).toEqual({ status: 'local-only' });
      expect(retry.calls).toEqual([]);
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
      localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
    }
  });

  it('never overwrites a backup held by another identity', async () => {
    const { deps, calls, signed } = publishDeps(
      backupState({ owner: OTHER_OWNER }),
    );
    const outcome = await publishIdentityBackupWith(DISCORD, deps);
    expect(outcome).toEqual({ status: 'foreign-owner', owner: OTHER_OWNER });
    expect(signed).toHaveLength(0);
    expect(calls).not.toContain('publish');
  });

  it('fails soft on a non-canonical id, missing identity, blob, wasm, put or update', async () => {
    expect((await publishIdentityBackupWith('', publishDeps(null).deps)).status).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { instanceIdFor: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { ownOwnerId: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { exportBlob: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { signBackup: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { contractWasm: async () => null }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { putInstance: async () => false }).deps)).status,
    ).toBe('failed');
    expect(
      (await publishIdentityBackupWith(DISCORD, publishDeps(null, { publishState: async () => false }).deps)).status,
    ).toBe('failed');
  });
});

/* ------------------------------------------------------------------------ */
/* Restore flow                                                             */
/* ------------------------------------------------------------------------ */

function restoreDeps(
  current: FreenetIdentityBackupState | null,
  overrides: Partial<IdentityBackupRestoreDeps> = {},
): IdentityBackupRestoreDeps & { imported: Array<{ blob: string; password: string }> } {
  const imported: Array<{ blob: string; password: string }> = [];
  return {
    instanceIdFor: async () => INSTANCE,
    getState: async () => current,
    importBlob: async (blob, password) => {
      imported.push({ blob, password });
      return true;
    },
    trace: () => {},
    imported,
    ...overrides,
  };
}

describe('restoreIdentityBackupWith', () => {
  it('imports the stored blob with the password', async () => {
    const deps = restoreDeps(backupState());
    const outcome = await restoreIdentityBackupWith(DISCORD, 'pw', deps);
    expect(outcome).toEqual({ status: 'restored', owner: OWNER });
    expect(deps.imported).toEqual([{ blob: blobFor(), password: 'pw' }]);
  });

  it('returns missing when the Discord id has no backup', async () => {
    const deps = restoreDeps(null);
    expect(await restoreIdentityBackupWith(DISCORD, 'pw', deps)).toEqual({ status: 'missing' });
    expect(deps.imported).toHaveLength(0);
  });

  it('refuses a blob whose header author does not match the signed owner', async () => {
    const deps = restoreDeps(backupState({ blob: blobFor(OTHER_OWNER) }));
    const outcome = await restoreIdentityBackupWith(DISCORD, 'pw', deps);
    expect(outcome).toEqual({ status: 'failed', reason: 'blob-mismatch' });
    expect(deps.imported).toHaveLength(0);
  });

  it('fails soft when the password does not open the blob', async () => {
    const deps = restoreDeps(backupState(), {
      importBlob: async () => {
        throw new Error('wrong password');
      },
    });
    const outcome = await restoreIdentityBackupWith(DISCORD, 'wrong', deps);
    expect(outcome).toEqual({ status: 'failed', reason: 'import-failed' });
  });

  it('fails soft on a non-canonical id or a missing instance id', async () => {
    expect((await restoreIdentityBackupWith('', 'pw', restoreDeps(backupState()))).status).toBe('failed');
    expect(
      (
        await restoreIdentityBackupWith(
          DISCORD,
          'pw',
          restoreDeps(backupState(), { instanceIdFor: async () => null }),
        )
      ).status,
    ).toBe('failed');
  });
});

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

describe('FreenetIdentityBackupClient', () => {
  let clients: FreenetIdentityBackupClient[] = [];

  afterEach(() => {
    for (const c of clients) c.disconnect();
    clients = [];
  });

  function build(
    stateValue: unknown,
    options: { open?: boolean; putOk?: boolean; getOk?: boolean; updateOk?: boolean } = {},
  ) {
    const gets: number[] = [];
    let puts = 0;
    let updates = 0;
    const factory = (_url: string, handler: { onOpen: () => void }) => {
      if (options.open !== false) handler.onOpen();
      return {
        get: async () => {
          gets.push(1);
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
      } as unknown as FreenetIdentityBackupConnection;
    };
    const client = new FreenetIdentityBackupClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory as never,
    });
    clients.push(client);
    return { client, gets, puts: () => puts, updates: () => updates };
  }

  it('reads a stored backup state', async () => {
    const { client } = build(backupState());
    expect(await client.getBackupState(INSTANCE)).toEqual(backupState());
  });

  it('returns null for an unpublished or unreachable instance', async () => {
    expect(await build(null).client.getBackupState(INSTANCE)).toBeNull();
    const broken = new FreenetIdentityBackupClient({
      createConnection: (() => {
        throw new Error('connection refused');
      }) as never,
    });
    clients.push(broken);
    expect(await broken.getBackupState(INSTANCE)).toBeNull();
    // An invalid instance id is refused before any connection attempt.
    expect(await build(backupState()).client.getBackupState('not a contract id')).toBeNull();
  });

  it('PUTs the instance with parameters and publishes a signed state', async () => {
    const { client, puts, updates } = build(null);
    const parameters = Array.from(new TextEncoder().encode(DISCORD));
    expect(await client.putBackupInstance(INSTANCE, [0, 97, 115, 109], parameters)).toBe(true);
    expect(puts()).toBe(1);
    expect(await client.publishBackupState(INSTANCE, backupState())).toBe(true);
    expect(updates()).toBe(1);
  });

  it('hands the node a PutRequest the FlatBuffers serializer can encode', async () => {
    // Regression: `container.contract.data` must be a real `ContractCodeT` (a
    // plain `{ data, codeHash }` has no `pack()`), and `relatedContracts` is a
    // REQUIRED FlatBuffers field (`null` makes `endPut` throw). Either defect
    // made `FreenetWsApi.put` throw before a byte reached the node, which is
    // what surfaced as `freenet_identity_backup_put_failed`.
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
      } as unknown as FreenetIdentityBackupConnection;
    };
    const client = new FreenetIdentityBackupClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory as never,
    });
    clients.push(client);
    const wasm = [0x00, 0x61, 0x73, 0x6d];
    const parameters = Array.from(new TextEncoder().encode(DISCORD));
    expect(await client.putBackupInstance(INSTANCE, wasm, parameters)).toBe(true);
    expect(captured).toHaveLength(1);
    expect(packPutRequest(captured[0]).byteLength).toBeGreaterThan(wasm.length);
  });

  it('reports refused PUT/UPDATE as false instead of throwing', async () => {
    // A PUT whose response never arrives is verified by GET: a hosted instance
    // answers, so a slow PutResponse still counts as hosted.
    const putSlow = build(null, { putOk: false });
    expect(
      await putSlow.client.putBackupInstance(INSTANCE, [0, 97, 115, 109], [1]),
    ).toBe(true);
    // Only when the follow-up GET also fails is the PUT reported as failed.
    const putRefused = build(null, { putOk: false, getOk: false });
    expect(
      await putRefused.client.putBackupInstance(INSTANCE, [0, 97, 115, 109], [1]),
    ).toBe(false);
    const updateRefused = build(null, { updateOk: false });
    expect(await updateRefused.client.publishBackupState(INSTANCE, backupState())).toBe(false);
  });

  it('settles the connect wait immediately on onErr / onClose (never waits out the timeout)', async () => {
    const silentNode = (fail: 'onErr' | 'onClose') => {
      const factory = (_url: string, handler: { onErr: () => void; onClose: () => void }) => {
        // The node refuses the connect right after the socket is created.
        setTimeout(() => (fail === 'onErr' ? handler.onErr() : handler.onClose()), 0);
        return {
          get: async () => ({ state: encode(null) }),
          put: async () => ({}),
          update: async () => ({ summary: [] }),
          disconnect: async () => undefined,
        } as unknown as FreenetIdentityBackupConnection;
      };
      const c = new FreenetIdentityBackupClient({
        url: 'ws://127.0.0.1:7509/v1/contract/command',
        createConnection: factory as never,
      });
      clients.push(c);
      return c;
    };

    for (const fail of ['onErr', 'onClose'] as const) {
      const startedAt = Date.now();
      expect(await silentNode(fail).getBackupState(INSTANCE)).toBeNull();
      // Well under FREENET_TIMELINE_CONNECT_TIMEOUT_MS (5s).
      expect(Date.now() - startedAt).toBeLessThan(500);
    }
  });
});

describe('flow-start owner is the sign guard (no re-read before signing)', () => {
  it('passes the owner resolved at flow start even if the identity switches mid-flow', async () => {
    let ownerCalls = 0;
    const expected: string[] = [];
    const { deps } = publishDeps(null, {
      ownOwnerId: async () => {
        ownerCalls += 1;
        return ownerCalls === 1 ? OWNER : 'switched-identity-id';
      },
      signBackup: async (_discordId, blob, version, updatedAt, expectedAuthorId) => {
        expected.push(expectedAuthorId);
        return backupState({ blob, version, updated_at: updatedAt });
      },
    });
    const outcome = await publishIdentityBackupWith(DISCORD, deps);
    expect(outcome.status).toBe('published');
    expect(expected).toEqual([OWNER]);
  });

  it('aborts mid-flow when the Discord binding changes after the flow starts', async () => {
    saveDiscordUserId(DISCORD, OWNER);
    try {
      let published = false;
      const { deps } = publishDeps(null, {
        getState: async () => {
          // The binding is swapped to another identity during the flow.
          localStorage.setItem(
            DISCORD_USER_ID_STORAGE_KEY,
            JSON.stringify({ authorId: OTHER_OWNER, discordId: DISCORD }),
          );
          return null;
        },
        publishState: async () => {
          published = true;
          return true;
        },
      });
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'failed', reason: 'binding-changed' });
      expect(published).toBe(false);
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
    }
  });

  it('refuses to publish when the identity differs from the binding owner', async () => {
    saveDiscordUserId(DISCORD, OTHER_OWNER);
    try {
      const { deps, calls } = publishDeps(null);
      const outcome = await publishIdentityBackupWith(DISCORD, deps);
      expect(outcome).toEqual({ status: 'failed', reason: 'binding-changed' });
      expect(calls).not.toContain('get');
      expect(calls).not.toContain('publish');
    } finally {
      localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
    }
  });

  it('skips publishing entirely for a local-only blocked identity/discord', async () => {
    const discordId = '80351110224678912';
    markLocalOnlyBackupBlocked({ discordId });
    try {
      expect(isLocalOnlyBackupBlocked({ discordId })).toBe(true);
      const { deps, calls } = publishDeps(null);
      const outcome = await publishIdentityBackupWith(discordId, deps);
      expect(outcome).toEqual({ status: 'local-only' });
      expect(calls).toEqual([]);
    } finally {
      localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
    }
  });
});
