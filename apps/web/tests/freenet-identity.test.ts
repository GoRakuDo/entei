/**
 * Tests for the Freenet identity IPC wrappers (docs §10.4 / §10.7 ①).
 * ---------------------------------------------------------------------------
 * No Rust process is started here: a fake `window.__TAURI_INTERNALS__.invoke`
 * stands in for the commands. What matters at this layer:
 * - the password-bearing commands go through the RAW invoke and never reach
 *   the trace journal (neither the command name nor the password),
 * - the signing command is called with camelCase args and returns the parsed
 *   wire post (or `null` when Rust answers with something unusable),
 * - the handle it sends is the one PINNED to the identity, so a profile rename
 *   cannot make one key sign under two names,
 * - the status command is traced (it carries no secrets),
 * - Android (Tauri too) runs the SAME identity runtime as desktop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  createFreenetIdentity,
  fetchFreenetIdentityStatus,
  hostFreenetIdentityContracts,
  identityRuntimeAvailable,
  isUnknownExpectedAuthorArg,
  lockFreenetIdentity,
  parseHostedIdentityContracts,
  parseIdentityStatus,
  signFreenetLikeRecord,
  signFreenetTimelineRecord,
  unlockFreenetIdentity,
} from '@/features/timeline/freenet-identity';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';

const STATUS = {
  exists: true,
  unlocked: true,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};

const SIGNED_POST = {
  id: 'f'.repeat(64),
  kind: 'post',
  author: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  name: 'Yosia',
  handle: '@yosia',
  message: 'こんにちは',
  created_at: 1_730_000_000_000,
  parent: null,
  reply_to_copy: null,
  pubkey: 'aa'.repeat(38),
  sig: 'bb'.repeat(70),
};

interface InvokeCall {
  command: string;
  args: Record<string, unknown>;
}

/** Fake Tauri runtime: records every command and answers from `handlers`. */
function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command];
    if (!handler) throw new Error(`unexpected command ${command}`);
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  return { calls, invoke };
}

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installAndroidUserAgent() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

function removeAndroidUserAgent() {
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
}

beforeEach(() => {
  resetTraceState();
});

afterEach(() => {
  removeTauri();
  removeAndroidUserAgent();
  vi.clearAllMocks();
  resetTraceState();
});

describe('parseIdentityStatus', () => {
  it('narrows a valid reply', () => {
    expect(parseIdentityStatus(STATUS)).toEqual(STATUS);
  });

  it('maps empty optional fields to null', () => {
    expect(
      parseIdentityStatus({ exists: false, unlocked: false, authorId: '', pubkeyHex: null }),
    ).toEqual({
      exists: false,
      unlocked: false,
      authorId: null,
      pubkeyHex: null,
      profileContractId: null,
    });
  });

  it('rejects replies that are not a status', () => {
    expect(parseIdentityStatus(null)).toBeNull();
    expect(parseIdentityStatus('nope')).toBeNull();
    expect(parseIdentityStatus({ exists: true })).toBeNull();
    expect(parseIdentityStatus({ exists: 'yes', unlocked: true })).toBeNull();
  });
});

describe('identityRuntimeAvailable', () => {
  it('is false in a plain browser', () => {
    expect(identityRuntimeAvailable()).toBe(false);
  });

  it('is true on desktop Tauri', () => {
    installTauri({});
    expect(identityRuntimeAvailable()).toBe(true);
  });

  it('is true on Android, which shares the desktop identity runtime', () => {
    installTauri({});
    installAndroidUserAgent();
    expect(identityRuntimeAvailable()).toBe(true);
  });
});

describe('password-bearing commands (raw invoke, never traced)', () => {
  it('create sends the password through the raw invoke and leaves no trace', async () => {
    const { calls } = installTauri({
      freenet_identity_create: () => STATUS,
    });
    const status = await createFreenetIdentity('super-secret-pw');
    expect(status).toEqual(STATUS);
    expect(calls).toEqual([
      { command: 'freenet_identity_create', args: { password: 'super-secret-pw' } },
    ]);
    for (const record of getTraceRecent()) {
      expect(record.data.cmd).not.toBe('freenet_identity_create');
      expect(JSON.stringify(record)).not.toContain('super-secret-pw');
    }
  });

  it('unlock sends the password through the raw invoke and leaves no trace', async () => {
    const { calls } = installTauri({
      freenet_identity_unlock: () => STATUS,
    });
    await unlockFreenetIdentity('another-secret');
    expect(calls).toEqual([
      { command: 'freenet_identity_unlock', args: { password: 'another-secret' } },
    ]);
    for (const record of getTraceRecent()) {
      expect(record.data.cmd).not.toBe('freenet_identity_unlock');
      expect(JSON.stringify(record)).not.toContain('another-secret');
    }
  });

  it('propagates a rejected password (AEAD failure)', async () => {
    installTauri({
      freenet_identity_unlock: () => {
        throw new Error('wrong password');
      },
    });
    await expect(unlockFreenetIdentity('bad')).rejects.toThrow('wrong password');
  });

  it('rejects an unusable reply instead of pretending it worked', async () => {
    installTauri({ freenet_identity_create: () => null });
    await expect(createFreenetIdentity('pw')).rejects.toThrow(
      'freenet_identity_create returned no status',
    );
  });
});

describe('traced commands (no secrets)', () => {
  it('reports the status through tracedInvoke', async () => {
    installTauri({ freenet_identity_status: () => STATUS });
    expect(await fetchFreenetIdentityStatus()).toEqual(STATUS);
    expect(
      getTraceRecent().some(
        (record) => record.event === 'invoke' && record.data.cmd === 'freenet_identity_status',
      ),
    ).toBe(true);
  });

  it('returns null without a Tauri runtime', async () => {
    expect(await fetchFreenetIdentityStatus()).toBeNull();
    expect(
      await signFreenetTimelineRecord({
        kind: 'post',
        created_at: 1,
        name: 'n',
        handle: '@x',
        message: 'm',
      }),
    ).toBeNull();
  });

  it('locks through tracedInvoke', async () => {
    installTauri({ freenet_identity_lock: () => ({ ...STATUS, unlocked: false }) });
    const status = await lockFreenetIdentity();
    expect(status?.unlocked).toBe(false);
  });
});

describe('signFreenetTimelineRecord', () => {
  const AUTHOR_ID = STATUS.authorId;

  it('calls the Rust signer with the daily record args and parses the record', async () => {
    const { calls } = installTauri({ freenet_timeline_sign_post: () => SIGNED_POST });
    const signed = await signFreenetTimelineRecord({
      kind: 'post',
      created_at: 1_730_000_000_000,
      name: 'Yosia',
      handle: '@yosia',
      message: 'こんにちは',
      parent: null,
      reply_to_copy: null,
    });
    expect(calls).toEqual([
      {
        command: 'freenet_timeline_sign_post',
        args: {
          kind: 'post',
          createdAt: 1_730_000_000_000,
          name: 'Yosia',
          handle: '@yosia',
          message: 'こんにちは',
          parent: null,
          replyToCopy: null,
        },
      },
    ]);
    expect(signed).toEqual(SIGNED_POST);
  });

  it('passes expectedAuthorId and falls back on an older command', async () => {
    const { calls } = installTauri({ freenet_timeline_sign_post: () => SIGNED_POST });
    await signFreenetTimelineRecord({
      kind: 'post',
      created_at: 1,
      name: 'Yosia',
      handle: '@yosia',
      message: 'm',
      expectedAuthorId: AUTHOR_ID,
    });
    expect(calls[0]?.args.expectedAuthorId).toBe(AUTHOR_ID);

    const legacy = installTauri({
      freenet_timeline_sign_post: (args) => {
        if ('expectedAuthorId' in args) {
          throw new Error('invalid args `expectedAuthorId` for command');
        }
        return SIGNED_POST;
      },
    });
    expect(
      await signFreenetTimelineRecord({
        kind: 'post',
        created_at: 1,
        name: 'Yosia',
        handle: '@yosia',
        message: 'm',
        expectedAuthorId: AUTHOR_ID,
      }),
    ).toEqual(SIGNED_POST);
    expect(legacy.calls).toHaveLength(2);
  });

  it('passes reply parent + reply_to_copy and refuses blank name/handle', async () => {
    const parent = 'a'.repeat(64);
    const copy = {
      id: parent,
      author: AUTHOR_ID,
      name: 'Yosia',
      handle: '@yosia',
      message: 'hello',
      created_at: 10,
    };
    const reply = {
      ...SIGNED_POST,
      id: 'b'.repeat(64),
      kind: 'reply',
      parent,
      reply_to_copy: copy,
    };
    const { calls } = installTauri({ freenet_timeline_sign_post: () => reply });
    const signed = await signFreenetTimelineRecord({
      kind: 'reply',
      created_at: 20,
      name: 'Yosia',
      handle: '@yosia',
      message: 'nice',
      parent,
      reply_to_copy: copy,
    });
    expect(calls[0]?.args.parent).toBe(parent);
    expect(calls[0]?.args.replyToCopy).toEqual(copy);
    expect(signed?.reply_to_copy?.id).toBe(parent);

    expect(
      await signFreenetTimelineRecord({
        kind: 'post',
        created_at: 1,
        name: '   ',
        handle: '@yosia',
        message: 'm',
      }),
    ).toBeNull();
    expect(
      await signFreenetTimelineRecord({
        kind: 'post',
        created_at: 1,
        name: 'Yosia',
        handle: '   ',
        message: 'm',
      }),
    ).toBeNull();
  });
});

describe('signFreenetLikeRecord', () => {
  const SIGNED_LIKE = {
    ...SIGNED_POST,
    id: 'e'.repeat(64),
    kind: 'like',
    message: 'like',
    parent: 'a'.repeat(64),
  };

  it('calls freenet_timeline_sign_like with camelCase args and parses the record', async () => {
    const { calls } = installTauri({
      freenet_timeline_sign_like: () => SIGNED_LIKE,
    });
    const signed = await signFreenetLikeRecord({
      created_at: 1_730_000_000_000,
      parent: 'a'.repeat(64),
      name: 'Yosia',
      handle: '@yosia',
    });
    expect(calls).toEqual([
      {
        command: 'freenet_timeline_sign_like',
        args: {
          createdAt: 1_730_000_000_000,
          parent: 'a'.repeat(64),
          name: 'Yosia',
          handle: '@yosia',
        },
      },
    ]);
    expect(signed).toEqual(SIGNED_LIKE);
  });

  it('returns null when locked or the reply record is malformed', async () => {
    installTauri({
      freenet_timeline_sign_like: () => {
        throw new Error('identity locked');
      },
    });
    expect(
      await signFreenetLikeRecord({
        created_at: 1,
        parent: 'a'.repeat(64),
        name: 'Yosia',
        handle: '@yosia',
      }),
    ).toBeNull();

    installTauri({
      freenet_timeline_sign_like: () => ({ ...SIGNED_LIKE, message: 'not-like' }),
    });
    expect(
      await signFreenetLikeRecord({
        created_at: 1,
        parent: 'a'.repeat(64),
        name: 'Yosia',
        handle: '@yosia',
      }),
    ).toBeNull();
  });
});

describe('freenet_identity_host_contracts', () => {
  const HOSTED = {
    author_id: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
    profile_instance_id: 'profile-instance',
    person_instance_id: 'person-instance',
    profile_hosted: true,
    person_hosted: false,
  };

  it('parses the hosted-contracts reply', () => {
    expect(parseHostedIdentityContracts(HOSTED)).toEqual({
      authorId: HOSTED.author_id,
      profileInstanceId: 'profile-instance',
      personInstanceId: 'person-instance',
      profileHosted: true,
      personHosted: false,
    });
    expect(parseHostedIdentityContracts(null)).toBeNull();
    expect(parseHostedIdentityContracts({ ...HOSTED, person_hosted: 'yes' })).toBeNull();
    expect(parseHostedIdentityContracts({ ...HOSTED, author_id: '' })).toBeNull();
  });

  it('invokes the command with no args (app-only) and returns the parsed reply', async () => {
    resetTraceState();
    const { calls } = installTauri({
      freenet_identity_host_contracts: () => HOSTED,
    });
    const hosted = await hostFreenetIdentityContracts();
    expect(calls).toEqual([{ command: 'freenet_identity_host_contracts', args: {} }]);
    expect(hosted?.authorId).toBe(HOSTED.author_id);
    expect(hosted?.personHosted).toBe(false);
  });

  it('is fail-soft: a rejected command returns null and is traced, never thrown', async () => {
    resetTraceState();
    installTauri({
      freenet_identity_host_contracts: () => {
        throw new Error('no identity');
      },
    });
    expect(await hostFreenetIdentityContracts()).toBeNull();
    // A malformed reply is also null (not a throw).
    installTauri({ freenet_identity_host_contracts: () => ({ nope: true }) });
    expect(await hostFreenetIdentityContracts()).toBeNull();
    expect(
      getTraceRecent().some(
        (entry) => entry.event === 'freenet_identity_contracts_host_failed',
      ),
    ).toBe(true);
  });
});

describe('Wave 2B-1 identity regressions', () => {
  const AUTHOR_ID = STATUS.authorId;

  it('passes commentsEnabled and extra through to the v4 signer', async () => {
    const { calls } = installTauri({ freenet_timeline_sign_post: () => SIGNED_POST });
    const signed = await signFreenetTimelineRecord({
      kind: 'post',
      created_at: 1_730_000_000_000,
      name: 'Yosia',
      handle: '@yosia',
      message: 'hello',
      commentsEnabled: false,
      extra: { source: 'entei' },
    });
    expect(signed).not.toBeNull();
    expect(calls[0]?.args.commentsEnabled).toBe(false);
    expect(calls[0]?.args.extra).toEqual({ source: 'entei' });

    const like = installTauri({ freenet_timeline_sign_like: () => ({ ...SIGNED_POST, kind: 'like', message: 'like', parent: 'a'.repeat(64) }) });
    await signFreenetLikeRecord({
      created_at: 1,
      parent: 'a'.repeat(64),
      name: 'Yosia',
      handle: '@yosia',
      commentsEnabled: false,
      extra: { source: 'entei' },
    });
    expect(like.calls[0]?.args.commentsEnabled).toBe(false);
    expect(like.calls[0]?.args.extra).toEqual({ source: 'entei' });
  });

  it('only treats an explicit expectedAuthorId unknown-arg error as legacy fallback', () => {
    expect(isUnknownExpectedAuthorArg(new Error('invalid args `expectedAuthorId` for command'))).toBe(true);
    expect(isUnknownExpectedAuthorArg(new Error('invalid args for command'))).toBe(false);
    expect(isUnknownExpectedAuthorArg(new Error('identity mismatch'))).toBe(false);
  });

  it('fails closed when expectedAuthorId is given and the signer returns another author', async () => {
    installTauri({
      freenet_timeline_sign_post: (args) => {
        if ('expectedAuthorId' in args) {
          throw new Error('invalid args `expectedAuthorId` for command');
        }
        return { ...SIGNED_POST, author: '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3' };
      },
    });
    const signed = await signFreenetTimelineRecord({
      kind: 'post',
      created_at: 1,
      name: 'Yosia',
      handle: '@yosia',
      message: 'm',
      expectedAuthorId: AUTHOR_ID,
    });
    expect(signed).toBeNull();
  });
});
