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
  lockFreenetIdentity,
  parseHostedIdentityContracts,
  parseIdentityStatus,
  signFreenetLikeSet,
  signFreenetPost,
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
  author: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  handle: '@yosia',
  message: 'こんにちは',
  created_at: 1_730_000_000_000,
  parent: null,
  comments_enabled: false,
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
    expect(await signFreenetPost({ created_at: 1, handle: '@x', message: 'm' })).toBeNull();
  });

  it('locks through tracedInvoke', async () => {
    installTauri({ freenet_identity_lock: () => ({ ...STATUS, unlocked: false }) });
    const status = await lockFreenetIdentity();
    expect(status?.unlocked).toBe(false);
  });
});

describe('signFreenetPost', () => {
  const AUTHOR_ID = STATUS.authorId;

  it('calls the Rust signer with camelCase args and parses the wire post', async () => {
    const { calls } = installTauri({ freenet_timeline_sign_post: () => SIGNED_POST });
    const signed = await signFreenetPost({
      created_at: 1_730_000_000_000,
      handle: '@yosia',
      message: 'こんにちは',
    });
    expect(calls).toEqual([
      {
        command: 'freenet_timeline_sign_post',
        args: {
          createdAt: 1_730_000_000_000,
          handle: '@yosia',
          message: 'こんにちは',
          parent: null,
          commentsEnabled: false,
        },
      },
    ]);
    expect(signed).toEqual(SIGNED_POST);
  });

  it('passes commentsEnabled for a top-level post and forces false for a reply', async () => {
    const parent = 'a'.repeat(64);
    const { calls } = installTauri({
      freenet_timeline_sign_post: (args) => ({
        ...SIGNED_POST,
        parent: (args.parent as string | null) ?? null,
        comments_enabled: args.commentsEnabled === true,
      }),
    });
    await signFreenetPost({
      created_at: 1,
      handle: '@yosia',
      message: 'top',
      commentsEnabled: true,
    });
    expect(calls[0]?.args.commentsEnabled).toBe(true);
    await signFreenetPost({
      created_at: 2,
      handle: '@yosia',
      message: 'reply',
      parent,
      commentsEnabled: true,
    });
    // A reply must never carry comments_enabled:true (contract rejects it).
    expect(calls[1]?.args.parent).toBe(parent);
    expect(calls[1]?.args.commentsEnabled).toBe(false);
  });

  it('passes expectedAuthorId when given and falls back on an older command', async () => {
    const { calls } = installTauri({
      freenet_timeline_sign_post: () => SIGNED_POST,
    });
    await signFreenetPost({
      created_at: 1,
      handle: '@yosia',
      message: 'm',
      expectedAuthorId: AUTHOR_ID,
    });
    expect(calls[0]?.args.expectedAuthorId).toBe(AUTHOR_ID);

    // Older command rejects the unknown argument → legacy call without it.
    const legacy = installTauri({
      freenet_timeline_sign_post: (args) => {
        if ('expectedAuthorId' in args) {
          throw new Error('invalid args `expectedAuthorId` for command');
        }
        return SIGNED_POST;
      },
    });
    expect(
      await signFreenetPost({
        created_at: 1,
        handle: '@yosia',
        message: 'm',
          expectedAuthorId: AUTHOR_ID,
      }),
    ).toEqual(SIGNED_POST);
    expect(legacy.calls).toHaveLength(2);
    expect('expectedAuthorId' in (legacy.calls[1]?.args ?? {})).toBe(false);

    // A genuine refusal (identity mismatch) is NOT retried unguarded.
    const refused = installTauri({
      freenet_timeline_sign_post: (args) => {
        if ('expectedAuthorId' in args) {
          throw new Error('identity mismatch: unlocked author differs');
        }
        return SIGNED_POST;
      },
    });
    expect(
      await signFreenetPost({
        created_at: 1,
        handle: '@yosia',
        message: 'm',
          expectedAuthorId: AUTHOR_ID,
      }),
    ).toBeNull();
    expect(refused.calls).toHaveLength(1);
  });

  it('passes the reply parent through to the Rust signer', async () => {
    const parent = 'a'.repeat(64);
    const reply = { ...SIGNED_POST, id: 'b'.repeat(64), parent };
    const { calls } = installTauri({ freenet_timeline_sign_post: () => reply });
    const signed = await signFreenetPost({
      created_at: 1_730_000_000_000,
      handle: '@yosia',
      message: 'こんにちは',
      parent,
    });
    expect(calls[0]?.args.parent).toBe(parent);
    expect(signed?.parent).toBe(parent);
  });

  it('signs the handle it is given verbatim (the profile contract handle, no device pin)', async () => {
    const { calls } = installTauri({
      freenet_timeline_sign_post: (args) => ({ ...SIGNED_POST, handle: args.handle }),
    });
    const signed = await signFreenetPost({
      created_at: 1,
      handle: '@renamed',
      message: 'b',
    });
    expect(calls[0]?.args.handle).toBe('@renamed');
    expect(signed?.handle).toBe('@renamed');
  });

  it('refuses to sign a blank handle', async () => {
    installTauri({ freenet_timeline_sign_post: () => SIGNED_POST });
    expect(
      await signFreenetPost({ created_at: 1, handle: '   ', message: 'm' }),
    ).toBeNull();
  });

  it('returns null when the signed post is incomplete (old wire shape)', async () => {
    installTauri({
      freenet_timeline_sign_post: () => {
        const { sig: _sig, ...unsigned } = SIGNED_POST;
        return unsigned;
      },
    });
    expect(
      await signFreenetPost({ created_at: 1, handle: '@x', message: 'm' }),
    ).toBeNull();
  });

  it('returns null when the identity is locked', async () => {
    installTauri({
      freenet_timeline_sign_post: () => {
        throw new Error('identity locked');
      },
    });
    expect(
      await signFreenetPost({ created_at: 1, handle: '@x', message: 'm' }),
    ).toBeNull();
  });

});

describe('signFreenetLikeSet', () => {
  const SIGNED_LIKE_SET = {
    author: STATUS.authorId,
    liked_post_ids: ['a'.repeat(64)],
    updated_at: 1_730_000_000_000,
    version: 1,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
  };

  it('calls the Rust like-set signer with camelCase args and parses the record', async () => {
    const { calls } = installTauri({
      freenet_timeline_sign_like_set: () => SIGNED_LIKE_SET,
    });
    const signed = await signFreenetLikeSet({
      liked_post_ids: ['a'.repeat(64)],
      updated_at: 1_730_000_000_000,
      version: 1,
    });
    expect(calls).toEqual([
      {
        command: 'freenet_timeline_sign_like_set',
        args: {
          likedPostIds: ['a'.repeat(64)],
          updatedAt: 1_730_000_000_000,
          version: 1,
        },
      },
    ]);
    expect(signed).toEqual(SIGNED_LIKE_SET);
  });

  it('passes expectedAuthorId when given and falls back on an older command', async () => {
    const { calls } = installTauri({
      freenet_timeline_sign_like_set: () => SIGNED_LIKE_SET,
    });
    await signFreenetLikeSet({
      liked_post_ids: ['a'.repeat(64)],
      updated_at: 1_730_000_000_000,
      version: 1,
      expectedAuthorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
    });
    expect(calls[0]?.args.expectedAuthorId).toBe(
      '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
    );

    // Suite: older command rejects the unknown argument.
    let attempt = 0;
    const legacy = installTauri({
      freenet_timeline_sign_like_set: (args) => {
        attempt += 1;
        if ('expectedAuthorId' in args) {
          throw new Error('invalid args `expectedAuthorId` for command');
        }
        return SIGNED_LIKE_SET;
      },
    });
    const signed = await signFreenetLikeSet({
      liked_post_ids: ['a'.repeat(64)],
      updated_at: 1_730_000_000_000,
      version: 1,
      expectedAuthorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
    });
    expect(attempt).toBe(2);
    expect(legacy.calls[1]?.args).toEqual({
      likedPostIds: ['a'.repeat(64)],
      updatedAt: 1_730_000_000_000,
      version: 1,
    });
    expect(signed).toEqual(SIGNED_LIKE_SET);

    // A genuine refusal (identity mismatch) is NOT retried unguarded.
    const refused = installTauri({
      freenet_timeline_sign_like_set: (args) => {
        if ('expectedAuthorId' in args) {
          throw new Error('identity mismatch: expected author differs');
        }
        return SIGNED_LIKE_SET;
      },
    });
    expect(
      await signFreenetLikeSet({
        liked_post_ids: ['a'.repeat(64)],
        updated_at: 1_730_000_000_000,
        version: 1,
        expectedAuthorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
      }),
    ).toBeNull();
    expect(refused.calls).toHaveLength(1);
  });

  it('returns null when the identity is locked or the record is malformed', async () => {
    installTauri({
      freenet_timeline_sign_like_set: () => {
        throw new Error('identity locked');
      },
    });
    expect(
      await signFreenetLikeSet({ liked_post_ids: [], updated_at: 1, version: 1 }),
    ).toBeNull();
    installTauri({
      freenet_timeline_sign_like_set: () => ({
        ...SIGNED_LIKE_SET,
        liked_post_ids: ['b'.repeat(64), 'a'.repeat(64)],
      }),
    });
    // Unsorted ids are not canonical: the parser drops the record.
    expect(
      await signFreenetLikeSet({ liked_post_ids: [], updated_at: 1, version: 1 }),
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
