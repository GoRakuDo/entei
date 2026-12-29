/**
 * nakama-profile-sync — avatar encoding + background avatar repair.
 * Pure client tests (no DOM rendering): shareLocalAvatar is mocked so the
 * encode ladder is deterministic in the node test host.
 */
import { afterEach, describe, expect, it, vi } from 'bun:test';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';
import { resetNakamaAvatarCacheForTest } from '@/features/nakama/entei-nakama-client';

const shareLocalAvatarMock = vi.hoisted(() => vi.fn());
vi.mock('@/features/player/profile/avatar-image', () => ({
  shareLocalAvatar: shareLocalAvatarMock,
}));

import {
  PENDING_PROFILE_PUBLISH_KEY,
  encodeAvatarForNakama,
  publishLocalProfileToNakama,
  resetNakamaProfileRepairStateForTest,
  syncLocalProfileFromNakama,
} from '@/features/nakama/nakama-profile-sync';
import {
  bindLocalProfileAuthor,
  type LocalProfile,
} from '@/features/player/profile/profile-store';

const PROFILE_STORAGE_KEY = 'entei.profile.v1';

/** Build a structurally valid tiny WebP data URL of `byteLength` bytes. */
function webpDataUrl(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const riffSize = byteLength - 8;
  bytes[4] = riffSize & 0xff;
  bytes[5] = (riffSize >> 8) & 0xff;
  bytes[6] = (riffSize >> 16) & 0xff;
  bytes[7] = (riffSize >> 24) & 0xff;
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/webp;base64,${btoa(binary)}`;
}

const TINY_WEBP = webpDataUrl(32);
const TINY_WEBP_BYTES = (() => {
  const binary = atob(TINY_WEBP.slice('data:image/webp;base64,'.length));
  return Array.from(binary, (ch) => ch.charCodeAt(0));
})();
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

function localProfile(overrides: Partial<LocalProfile> = {}): LocalProfile {
  return {
    schemaVersion: 1,
    name: 'Alice',
    username: 'alice',
    bio: '',
    avatar: TINY_WEBP,
    ...overrides,
  };
}

function seedLocalProfile(profile: LocalProfile): void {
  localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
}

function installTauri(
  handlers: Record<string, (args: Record<string, unknown>) => unknown>,
) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command];
    if (!handler) throw new Error(`unexpected command ${command}`);
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
    convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  };
  return { calls, invoke };
}

function removeTauri(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const PUBLISHED = {
  id: 'published-1',
  schemaVersion: 1,
  caseId: 'TimeLineBoard-2026-12-29',
  binderId: null,
  kind: 'entei.profile.core',
  policy: 'immutable',
  authorId: 'author-a',
  parentId: null,
  createdAtMs: 1000,
  version: 1,
  body: { display_name: 'Alice', handle: '@alice', bio: '' },
  blobHash: null,
};

afterEach(() => {
  removeTauri();
  resetNakamaAvatarCacheForTest();
  resetNakamaProfileRepairStateForTest();
  resetTraceState();
  shareLocalAvatarMock.mockReset();
  localStorage.clear();
});

describe('encodeAvatarForNakama', () => {
  it('returns an already-valid <=64KiB WebP without invoking the encoder', async () => {
    const encodeFn = vi.fn();
    expect(await encodeAvatarForNakama(TINY_WEBP, encodeFn)).toEqual(TINY_WEBP_BYTES);
    expect(encodeFn).not.toHaveBeenCalled();
  });

  it('converts a PNG data URL through shareLocalAvatar under the 64KiB cap', async () => {
    const encodeFn = vi.fn(async () => ({
      kind: 'shared' as const,
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    }));
    expect(await encodeAvatarForNakama(PNG_DATA_URL, encodeFn)).toEqual(TINY_WEBP_BYTES);
    expect(encodeFn).toHaveBeenCalledWith(PNG_DATA_URL, 64 * 1024);
  });

  it('converts an oversized WebP through the encoder', async () => {
    const oversized = webpDataUrl(70 * 1024);
    const encodeFn = vi.fn(async () => ({
      kind: 'shared' as const,
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 128,
      bytes: 32,
    }));
    expect(await encodeAvatarForNakama(oversized, encodeFn)).toEqual(TINY_WEBP_BYTES);
    expect(encodeFn).toHaveBeenCalledWith(oversized, 64 * 1024);
  });

  it('traces once and returns undefined when conversion fails', async () => {
    resetTraceState();
    const encodeFn = vi.fn(async () => ({
      kind: 'failed' as const,
      reason: 'over-budget' as const,
    }));
    expect(await encodeAvatarForNakama(PNG_DATA_URL, encodeFn)).toBeUndefined();
    const failed = getTraceRecent().filter(
      (entry) => entry.event === 'nakama_avatar_encode_failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.reason).toBe('over-budget');
  });

  it('traces invalid-webp when the encoder claims shared but data is not WebP', async () => {
    resetTraceState();
    const encodeFn = vi.fn(async () => ({
      kind: 'shared' as const,
      dataUrl: 'data:image/webp;base64,AAAA',
      mime: 'image/webp',
      edge: 128,
      bytes: 3,
    }));
    expect(await encodeAvatarForNakama(PNG_DATA_URL, encodeFn)).toBeUndefined();
    const failed = getTraceRecent().filter(
      (entry) => entry.event === 'nakama_avatar_encode_failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.reason).toBe('invalid-webp');
  });
});

describe('publishLocalProfileToNakama avatar publishing', () => {
  it('publishes converted avatarWebp for a PNG local avatar', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });
    const ok = await publishLocalProfileToNakama(
      localProfile({ avatar: PNG_DATA_URL }),
    );
    expect(ok).toBe(true);
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_publish_profile',
      args: {
        displayName: 'Alice',
        handle: '@alice',
        avatarWebp: TINY_WEBP_BYTES,
      },
    });
  });

  it('still publishes text without avatarWebp when conversion fails', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'failed',
      reason: 'decode',
    });
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });
    const ok = await publishLocalProfileToNakama(
      localProfile({ avatar: PNG_DATA_URL }),
    );
    expect(ok).toBe(true);
    const publish = calls.find(
      (call) => call.command === 'plugin:entei-nakama|nakama_publish_profile',
    );
    expect(publish?.args).toEqual({ displayName: 'Alice', handle: '@alice' });
    expect('avatarWebp' in (publish?.args ?? {})).toBe(false);
  });

  it('clears PENDING_PROFILE_PUBLISH_KEY on success and keeps it on failure', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });
    expect(await publishLocalProfileToNakama(localProfile())).toBe(true);
    expect(localStorage.getItem(PENDING_PROFILE_PUBLISH_KEY)).toBeNull();

    removeTauri();
    installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => {
        throw new Error('ipc down');
      },
    });
    expect(await publishLocalProfileToNakama(localProfile())).toBe(false);
    expect(localStorage.getItem(PENDING_PROFILE_PUBLISH_KEY)).toBe('1');
  });
});

describe('syncLocalProfileFromNakama avatar repair', () => {
  it('auto-publishes a missing remote avatar once per local image', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    seedLocalProfile(localProfile({ avatar: PNG_DATA_URL }));
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-a',
        displayName: 'Alice',
        handle: '@alice',
        bio: '',
        blobHash: null,
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });

    await syncLocalProfileFromNakama();
    await syncLocalProfileFromNakama();
    await flushAsync();

    const publishes = calls.filter(
      (call) => call.command === 'plugin:entei-nakama|nakama_publish_profile',
    );
    expect(publishes).toHaveLength(1);
    expect(publishes[0]?.args).toEqual({
      displayName: 'Alice',
      handle: '@alice',
      avatarWebp: TINY_WEBP_BYTES,
    });
    // Local custom image is preserved (remote blob was absent).
    const stored = JSON.parse(
      localStorage.getItem(PROFILE_STORAGE_KEY) ?? '{}',
    ) as { avatar?: string };
    expect(stored.avatar).toBe(PNG_DATA_URL);
  });

  it('does not trigger repair when the remote avatar blob hash exists', async () => {
    seedLocalProfile(localProfile({ avatar: PNG_DATA_URL }));
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-a',
        displayName: 'Alice',
        handle: '@alice',
        bio: '',
        blobHash: 'hash-a',
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_get_blob': () => {
        throw new Error('blob unavailable');
      },
    });

    await syncLocalProfileFromNakama();
    await flushAsync();

    expect(
      calls.some((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toBe(false);
  });

  it('never triggers repair for another author id', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    bindLocalProfileAuthor('author-a');
    seedLocalProfile(localProfile({ avatar: PNG_DATA_URL }));
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-b',
        displayName: 'Bob',
        handle: '@bob',
        bio: '',
        blobHash: null,
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });

    await syncLocalProfileFromNakama({ authorId: 'author-b' });
    await flushAsync();

    expect(
      calls.some((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toBe(false);
  });

  it('repair publishes the resolved remote text with avatarWebp (no rollback)', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    seedLocalProfile(
      localProfile({
        name: 'Old Local',
        username: 'old_local',
        bio: 'old bio',
        avatar: PNG_DATA_URL,
      }),
    );
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-a',
        displayName: 'Remote New',
        handle: '@remote_new',
        bio: 'remote bio',
        blobHash: null,
        version: 2,
        updatedAtMs: 2,
      }),
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });

    await syncLocalProfileFromNakama();
    await flushAsync();

    const publishes = calls.filter(
      (call) => call.command === 'plugin:entei-nakama|nakama_publish_profile',
    );
    expect(publishes).toHaveLength(1);
    expect(publishes[0]?.args).toEqual({
      displayName: 'Remote New',
      handle: '@remote_new',
      bio: 'remote bio',
      avatarWebp: TINY_WEBP_BYTES,
    });
  });

  it('does not call nakama_publish_profile when repair encoding fails', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'failed',
      reason: 'unsupported',
    });
    seedLocalProfile(localProfile({ avatar: PNG_DATA_URL }));
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-a',
        displayName: 'Alice',
        handle: '@alice',
        bio: '',
        blobHash: null,
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
    });

    await syncLocalProfileFromNakama();
    await flushAsync();

    expect(
      calls.some((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toBe(false);
    expect(localStorage.getItem(PENDING_PROFILE_PUBLISH_KEY)).toBeNull();
  });

  it('serializes a repair publish behind an in-flight explicit publish', async () => {
    shareLocalAvatarMock.mockResolvedValue({
      kind: 'shared',
      dataUrl: TINY_WEBP,
      mime: 'image/webp',
      edge: 256,
      bytes: 32,
    });
    seedLocalProfile(localProfile({ avatar: PNG_DATA_URL }));
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    let publishCount = 0;
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'author-a',
        displayName: 'Alice',
        handle: '@alice',
        bio: '',
        blobHash: null,
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_publish_profile': async () => {
        publishCount += 1;
        const current = publishCount;
        order.push(`start-${current}`);
        if (current === 1) {
          await firstGate;
          order.push('end-1');
        }
        return PUBLISHED;
      },
    });

    const first = publishLocalProfileToNakama(
      localProfile({ avatar: PNG_DATA_URL }),
    );
    while (
      !calls.some((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile')
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    await syncLocalProfileFromNakama();
    await flushAsync();
    expect(
      calls.filter((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toHaveLength(1);
    expect(order).toEqual(['start-1']);

    releaseFirst();
    await first;
    await flushAsync();
    expect(
      calls.filter((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toHaveLength(2);
    expect(order).toEqual(['start-1', 'end-1', 'start-2']);
  });
});
