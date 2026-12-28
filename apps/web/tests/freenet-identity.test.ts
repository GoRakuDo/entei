/**
 * Tests for the local identity IPC wrappers (docs §10.4 / §10.7 ①).
 * ---------------------------------------------------------------------------
 * No Rust process is started here: a fake `window.__TAURI_INTERNALS__.invoke`
 * stands in for the six surviving local key commands (`status`, `create`,
 * `unlock`, `lock`, `export_backup`, `import_backup`). What matters at this
 * layer:
 * - the password-bearing commands go through the RAW invoke and never reach
 *   the trace journal (neither the command name nor the password),
 * - the status command is traced (it carries no secrets),
 * - Android (Tauri too) runs the SAME identity runtime as desktop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  createFreenetIdentity,
  exportFreenetIdentityBackup,
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  importFreenetIdentityBackup,
  lockFreenetIdentity,
  parseIdentityStatus,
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
  });

  it('locks through tracedInvoke', async () => {
    installTauri({ freenet_identity_lock: () => ({ ...STATUS, unlocked: false }) });
    const status = await lockFreenetIdentity();
    expect(status?.unlocked).toBe(false);
  });
});

describe('encrypted identity backup commands (raw invoke)', () => {
  it('exports the encrypted identity blob', async () => {
    const { calls } = installTauri({
      freenet_identity_export_backup: () => 'YmFzZTY0LWJsb2I=',
    });
    expect(await exportFreenetIdentityBackup()).toBe('YmFzZTY0LWJsb2I=');
    expect(calls).toEqual([
      { command: 'freenet_identity_export_backup', args: {} },
    ]);
  });

  it('imports a backup with the password and leaves no trace', async () => {
    const { calls } = installTauri({
      freenet_identity_import_backup: () => STATUS,
    });
    const status = await importFreenetIdentityBackup('YmFzZTY0LWJsb2I=', 'secret-pw');
    expect(status).toEqual(STATUS);
    expect(calls).toEqual([
      {
        command: 'freenet_identity_import_backup',
        args: { blob: 'YmFzZTY0LWJsb2I=', password: 'secret-pw' },
      },
    ]);
    for (const record of getTraceRecent()) {
      expect(record.data.cmd).not.toBe('freenet_identity_import_backup');
      expect(JSON.stringify(record)).not.toContain('secret-pw');
    }
  });
});
