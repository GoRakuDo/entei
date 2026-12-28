/**
 * TimelineFeed — retired timeline migration retry regressions (real-device bugs).
 *
 * Covers:
 * - Android trace: empty SQLite device connects with 0 peers, `freenet_ready`
 *   fires and the retired migration aborts (`existingUnavailable`), then the
 *   next successful sync retries it dynamically for `2026-12-23 00:00:00.000`
 *   and restores the post exactly once.
 * - HIGH-1: a NotFound-only first pass (`contractsRead: 0`) still retries on the
 *   next sync (attempt: 2), and the session cap stops after 3 attempts.
 * - MED-3 Test A: two old blocks with the same author / created_at / message
 *   but different display name/handle re-sign to one v4 immutable id → one
 *   publish and one UI row (no duplicate).
 * - MED-3 Test D: a post older than 7 days is restored once and never
 *   duplicated on later sync passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import TimelineFeed from '@/components/home/TimelineFeed';
import { setLocalProfileNameAndUsername } from '@/features/player/profile/profile-store';
import {
  FREENET_OWNER_AUTHOR_ID,
  FreenetTimelineClient,
  type FreenetTimelineRecord,
} from '@/features/timeline/freenet-timeline';
import type { TimelineState } from '@/features/timeline/timeline-store';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const traceStub = vi.hoisted(() => ({
  events: [] as Array<{ scope: string; event: string; data?: unknown }>,
}));
vi.mock('@/features/trace/trace-logger', () => ({
  trace: (scope: string, event: string, data?: unknown) => {
    traceStub.events.push({ scope, event, data });
  },
  traceError: () => undefined,
  tracedInvoke: async () => {
    throw new Error('tracedInvoke is not expected in this test');
  },
}));

const OWNER = FREENET_OWNER_AUTHOR_ID;
const OLD_POST_ID = 'd'.repeat(64);
const NEW_POST_ID = 'c'.repeat(64);
const RETIRED_LABEL = '2026-12-23 00:00:00.000';
const RESTORED_MESSAGE = 'pulih dari 23 Des';
const RETIRED_CREATED_AT = Date.UTC(2026, 11, 23, 12, 34, 5);
const FIXED_NOW = Date.UTC(2026, 11, 28, 14, 2, 47);

const fake = vi.hoisted(() => ({
  peersJoined: false,
  retiredAvailable: true,
  fetchCalls: 0,
  readIds: [] as string[],
  published: [] as FreenetTimelineRecord[],
  publishedDays: [] as string[],
  currentRecords: [] as FreenetTimelineRecord[],
  retiredStates: {} as Record<string, number[]>,
  dynamicIdsByLabel: {} as Record<string, string[]>,
  listener: null as ((records: readonly FreenetTimelineRecord[]) => void) | null,
}));

const ipc = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    ipc.calls.push({ command, args });
    switch (command) {
      case 'freenet_retired_timeline_contract_ids':
        return ['RETIRED_STATIC'];
      case 'freenet_timeline_retired_ids_for_labels': {
        const labels = Array.isArray(args?.labels) ? (args.labels as string[]) : [];
        const out: string[] = [];
        for (const label of labels) {
          const ids = fake.dynamicIdsByLabel[label];
          if (Array.isArray(ids)) out.push(...ids);
        }
        return out;
      }
      case 'freenet_retired_timeline_state_records': {
        const state = Array.isArray(args?.state) ? (args.state as number[]) : [];
        return new TextDecoder().decode(Uint8Array.from(state));
      }
      case 'freenet_timeline_record_is_valid':
        return false;
      default:
        throw new Error(`unexpected ipc command: ${command}`);
    }
  },
}));

const emptyState = {
  schemaVersion: 1 as const,
  posts: [] as TimelineState['posts'],
  likedIds: [] as string[],
  comments: [] as TimelineState['comments'],
};

vi.mock('@/features/player/tauri-bridge', async () => {
  const actual = await import('@/features/player/tauri-bridge');
  return { ...actual, isTauri: () => true };
});

vi.mock('@/features/player/profile/profile-store', async () => {
  const actual = await import('@/features/player/profile/profile-store');
  return { ...actual, loadLocalProfile: async () => actual.readLocalProfile() };
});

vi.mock('@/features/timeline/timeline-store', async () => {
  const actual = await import('@/features/timeline/timeline-store');
  return {
    ...actual,
    loadCanonicalIdMap: vi.fn(async () => ({})),
    loadDeletedTimelineIds: vi.fn(async () => []),
    loadTimelineStateResult: vi.fn(async () => ({
      ok: true as const,
      state: { ...emptyState, posts: [], comments: [] },
    })),
    loadTimelineState: vi.fn(async () => ({
      ...emptyState,
      posts: [],
      comments: [],
    })),
    loadTimelineCommentsForParents: vi.fn(async () => []),
  };
});

vi.mock('@/features/timeline/freenet-profile-runtime', () => ({
  hydrateLocalProfileFromFreenet: async () => false,
  loadFeedProfileAvatars: async () => ({ urls: new Map(), failed: false }),
  loadFeedProfileLastActive: async () => new Map(),
  loadFeedProfiles: async () => new Map(),
}));

vi.mock('@/features/timeline/freenet-identity-backup-runtime', () => ({
  publishStoredIdentityBackup: async () => ({ status: 'local-only' as const }),
}));

vi.mock('@/features/timeline/person-bundle-runtime', () => ({
  noteOwnLikedPostIds: () => undefined,
  publishOwnPersonBundle: async () => undefined,
  recordOwnSignedPost: () => undefined,
  syncOwnPersonBundle: async () => null,
}));

vi.mock('@/features/timeline/freenet-activity', () => ({
  recordTimelineReactionDb: async () => false,
  recordTimelineViewDb: async () => false,
}));

vi.mock('@/features/player/profile/discord-avatar-migration', () => ({
  adoptSavedDiscordAvatarOnce: async () => null,
}));

const identityStub = vi.hoisted(() => ({
  signed: null as FreenetTimelineRecord | null,
  signInputs: [] as Array<Record<string, unknown>>,
  status: null as {
    exists: boolean;
    unlocked: boolean;
    authorId: string | null;
    pubkeyHex: string | null;
    profileContractId: string | null;
  } | null,
}));
vi.mock('@/features/timeline/freenet-identity', () => ({
  identityRuntimeAvailable: () => false,
  fetchFreenetIdentityStatus: async () => identityStub.status,
  signFreenetTimelineRecord: async (input: Record<string, unknown>) => {
    identityStub.signInputs.push(input);
    return identityStub.signed;
  },
}));

function oldRetiredRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return {
    id: OLD_POST_ID,
    kind: 'post',
    author: OWNER,
    name: 'Yosia',
    handle: '@yosia',
    message: RESTORED_MESSAGE,
    created_at: RETIRED_CREATED_AT,
    parent: null,
    reply_to_copy: null,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

function resignedRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return {
    id: NEW_POST_ID,
    kind: 'post',
    author: OWNER,
    name: 'Yosia',
    handle: '@yosia',
    message: RESTORED_MESSAGE,
    created_at: RETIRED_CREATED_AT,
    parent: null,
    reply_to_copy: null,
    pubkey: 'aa'.repeat(38),
    sig: 'cc'.repeat(35),
    ...over,
  };
}

function encodeState(records: FreenetTimelineRecord[]): number[] {
  return Array.from(
    new TextEncoder().encode(JSON.stringify({ schema_version: 1, records })),
  );
}

function retiredDoneEvents(): Array<Record<string, unknown>> {
  return traceStub.events
    .filter((entry) => entry.event === 'freenet_migrate_retired_done')
    .map((entry) => entry.data as Record<string, unknown>);
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = 'id';
  ipc.calls = [];
  traceStub.events = [];
  fake.peersJoined = false;
  fake.retiredAvailable = true;
  fake.fetchCalls = 0;
  fake.readIds = [];
  fake.published = [];
  fake.publishedDays = [];
  fake.currentRecords = [];
  fake.retiredStates = { DYN_2026_12_23: encodeState([oldRetiredRecord()]) };
  fake.dynamicIdsByLabel = { [RETIRED_LABEL]: ['DYN_2026_12_23'] };
  fake.listener = null;
  identityStub.signed = resignedRecord();
  identityStub.signInputs = [];
  identityStub.status = {
    exists: true,
    unlocked: true,
    authorId: OWNER,
    pubkeyHex: 'aa'.repeat(32),
    profileContractId: null,
  };
  global.ResizeObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  }) as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();

  vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
    async function (this: FreenetTimelineClient, listener) {
      fake.listener = listener as typeof fake.listener;
      // Real client: local-GET fallback marks online even with peers still 0.
      (this as unknown as { markOnline: () => void }).markOnline();
      return true;
    },
  );
  vi.spyOn(FreenetTimelineClient.prototype, 'loadFullStateDetailed').mockImplementation(
    async () => {
      fake.fetchCalls += 1;
      if (!fake.peersJoined) {
        return {
          kind: 'error' as const,
          state: { schema_version: 1 as const, records: [] },
        };
      }
      return {
        kind: 'ok' as const,
        state: { schema_version: 1 as const, records: [...fake.currentRecords] },
      };
    },
  );
  vi.spyOn(FreenetTimelineClient.prototype, 'getContractRawState').mockImplementation(
    async (contractId: string) => {
      fake.readIds.push(contractId);
      if (!fake.peersJoined) {
        return {
          kind: 'error' as const,
          reason: 'peer has not joined the network yet',
        };
      }
      if (!fake.retiredAvailable) return { kind: 'empty' as const };
      const bytes = fake.retiredStates[contractId];
      if (bytes === undefined) return { kind: 'empty' as const };
      return { kind: 'ok' as const, bytes };
    },
  );
  vi.spyOn(FreenetTimelineClient.prototype, 'publishRecordNow').mockImplementation(
    async (record: FreenetTimelineRecord, day: string) => {
      fake.published.push(record);
      fake.publishedDays.push(day);
      fake.currentRecords = [...fake.currentRecords, record];
      // Mirror the real client: publishRecordToDay merges + emits the record.
      fake.listener?.([...fake.currentRecords]);
      return true;
    },
  );
  vi.spyOn(FreenetTimelineClient.prototype, 'refresh').mockImplementation(async () => {
    if (!fake.peersJoined) return false;
    fake.listener?.([...fake.currentRecords]);
    return true;
  });
  vi.spyOn(FreenetTimelineClient.prototype, 'disconnect').mockImplementation(
    () => undefined,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals?.();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('TimelineFeed retired migration retry (Android peers:0 bug)', () => {
  it('retries after existingUnavailable and restores the 2026-12-23 post once', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    render(<TimelineFeed />);

    // First pass: freenet_ready fired with peers still 0 -> current-state read
    // fails -> existingUnavailable abort, dynamic derivation never runs.
    await waitFor(() => {
      expect(
        ipc.calls.some(
          (call) => call.command === 'freenet_retired_timeline_contract_ids',
        ),
      ).toBe(true);
      expect(fake.fetchCalls).toBe(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      ipc.calls.some(
        (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
      ),
    ).toBe(false);
    expect(fake.published).toEqual([]);
    expect(fake.readIds).toEqual([]);
    // The old centre "load older posts" pill is gone (empty Android screen).
    expect(
      screen.queryByRole('button', { name: 'Muat pos yang lebih lama' }),
    ).toBeNull();

    // Peers join the ring 30s later. Online status does not re-fire; the next
    // successful remote read emission (periodic GET / refresh) retries.
    fake.peersJoined = true;
    await act(async () => {
      fake.listener?.([]);
    });
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });

    const labelCall = ipc.calls.find(
      (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
    );
    const labels = labelCall?.args?.labels;
    expect(Array.isArray(labels)).toBe(true);
    expect(labels as string[]).toContain(RETIRED_LABEL);
    expect(fake.readIds).toContain('DYN_2026_12_23');
    expect(fake.published[0]?.id).toBe(NEW_POST_ID);

    // The recovered post is rendered exactly once.
    const restored = await screen.findAllByText(RESTORED_MESSAGE);
    expect(restored).toHaveLength(1);

    // A later successful sync with the same record does not duplicate it and
    // the finished migration is not re-run.
    const dynamicCallsBefore = ipc.calls.filter(
      (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
    ).length;
    await act(async () => {
      fake.listener?.([...fake.currentRecords]);
    });
    expect(screen.getAllByText(RESTORED_MESSAGE)).toHaveLength(1);
    expect(fake.published).toHaveLength(1);
    expect(
      ipc.calls.filter(
        (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
      ).length,
    ).toBe(dynamicCallsBefore);
  });

  it('retries a NotFound-only pass (contractsRead 0) on the next sync with attempt 2', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    fake.peersJoined = true;
    fake.retiredAvailable = false;
    render(<TimelineFeed />);

    await waitFor(() => {
      expect(retiredDoneEvents()).toHaveLength(1);
    });
    const first = retiredDoneEvents()[0]!;
    expect(first.attempt).toBe(1);
    expect(first.contractsRead).toBe(0);
    expect(Number(first.skipped)).toBeGreaterThan(0);
    expect(fake.published).toEqual([]);

    // Ring now answers: the next successful sync retries and restores.
    fake.retiredAvailable = true;
    await act(async () => {
      fake.listener?.([]);
    });
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });
    const second = retiredDoneEvents()[1]!;
    expect(second.attempt).toBe(2);
    expect(Number(second.contractsRead)).toBeGreaterThanOrEqual(1);
    expect(second.reSigned).toBe(1);
    expect(await screen.findAllByText(RESTORED_MESSAGE)).toHaveLength(1);
  });

  it('stops after 3 automatic attempts and never storms the network', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    fake.peersJoined = true;
    fake.retiredAvailable = false;
    render(<TimelineFeed />);

    await waitFor(() => {
      expect(retiredDoneEvents()).toHaveLength(1);
    });
    for (const expected of [2, 3]) {
      await act(async () => {
        fake.listener?.([]);
      });
      await waitFor(() => {
        expect(retiredDoneEvents()).toHaveLength(expected);
      });
    }
    expect(retiredDoneEvents().map((entry) => entry.attempt)).toEqual([1, 2, 3]);
    expect(
      traceStub.events.some(
        (entry) =>
          entry.event === 'freenet_migrate_retired_retry_exhausted' &&
          (entry.data as { attempt?: number } | undefined)?.attempt === 3,
      ),
    ).toBe(true);

    // Further successful syncs must not trigger attempt 4.
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        fake.listener?.([]);
      });
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(retiredDoneEvents()).toHaveLength(3);
    expect(fake.published).toEqual([]);
    expect(
      ipc.calls.filter(
        (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
      ).length,
    ).toBe(3);
  });

  it('dedupes two old blocks (same author/created_at/message, different display) to one publish and one row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    // Representative kasou fixture: same author + created_at (2026-12-23
    // 19:06:21.116Z) + message; older blocks carried different profile text.
    const SAME_CREATED_AT = 1798052781116;
    const SAME_MESSAGE = 'kasou duplicate proof';
    const blockA = oldRetiredRecord({
      id: 'e'.repeat(64),
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
      message: SAME_MESSAGE,
      created_at: SAME_CREATED_AT,
    });
    const blockB = oldRetiredRecord({
      id: 'f'.repeat(64),
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: SAME_MESSAGE,
      created_at: SAME_CREATED_AT,
    });
    fake.peersJoined = true;
    fake.dynamicIdsByLabel = { [RETIRED_LABEL]: ['DYN_OLD_A', 'DYN_OLD_B'] };
    fake.retiredStates = {
      DYN_OLD_A: encodeState([blockA]),
      DYN_OLD_B: encodeState([blockB]),
    };
    identityStub.signed = resignedRecord({
      created_at: SAME_CREATED_AT,
      message: SAME_MESSAGE,
    });

    render(<TimelineFeed />);
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });

    const done = retiredDoneEvents().at(-1)!;
    expect(done.contractsRead).toBe(2);
    expect(done.reSigned).toBe(1);
    expect(fake.readIds).toContain('DYN_OLD_A');
    expect(fake.readIds).toContain('DYN_OLD_B');
    expect(fake.published[0]?.id).toBe(NEW_POST_ID);
    expect(await screen.findAllByText(SAME_MESSAGE)).toHaveLength(1);

    // Re-emitting the same current record bytes never duplicates the row.
    await act(async () => {
      fake.listener?.([...fake.currentRecords]);
    });
    expect(screen.getAllByText(SAME_MESSAGE)).toHaveLength(1);
    expect(fake.published).toHaveLength(1);
  });

  it('does not consume the retry budget while locked and migrates after unlock', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    fake.peersJoined = true;
    identityStub.status = {
      exists: true,
      unlocked: false,
      authorId: null,
      pubkeyHex: null,
      profileContractId: null,
    };
    render(<TimelineFeed />);

    await waitFor(() => {
      expect(retiredDoneEvents()).toHaveLength(1);
    });
    // Locked passes do no GETs and must not consume the 3-attempt cap.
    for (const expected of [2, 3, 4]) {
      await act(async () => {
        fake.listener?.([]);
      });
      await waitFor(() => {
        expect(retiredDoneEvents()).toHaveLength(expected);
      });
    }
    expect(retiredDoneEvents().every((entry) => entry.locked === true)).toBe(
      true,
    );
    expect(
      traceStub.events.some(
        (entry) => entry.event === 'freenet_migrate_retired_retry_exhausted',
      ),
    ).toBe(false);
    expect(fake.published).toEqual([]);
    expect(fake.readIds).toEqual([]);

    // Unlock: the next sync retries with a fresh budget and restores.
    identityStub.status = {
      exists: true,
      unlocked: true,
      authorId: OWNER,
      pubkeyHex: 'aa'.repeat(32),
      profileContractId: null,
    };
    await act(async () => {
      fake.listener?.([]);
    });
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });
    const unlockedDone = retiredDoneEvents().at(-1)!;
    expect(unlockedDone.locked).toBe(false);
    expect(unlockedDone.contractsRead).toBe(1);
    expect(unlockedDone.reSigned).toBe(1);
    expect(await screen.findAllByText(RESTORED_MESSAGE)).toHaveLength(1);
  });

  it('restores a post older than 7 days once and never duplicates it on later syncs', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const OLD_LABEL = '2026-12-15 00:00:00.000';
    const OLD_CREATED_AT = Date.UTC(2026, 11, 15, 8, 0, 0);
    const OLD_MESSAGE = 'lebih dari tujuh hari';
    fake.peersJoined = true;
    fake.dynamicIdsByLabel = { [OLD_LABEL]: ['DYN_OLD_15'] };
    fake.retiredStates = {
      DYN_OLD_15: encodeState([
        oldRetiredRecord({
          created_at: OLD_CREATED_AT,
          message: OLD_MESSAGE,
        }),
      ]),
    };
    identityStub.signed = resignedRecord({
      created_at: OLD_CREATED_AT,
      message: OLD_MESSAGE,
    });

    render(<TimelineFeed />);
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });
    const labelCall = ipc.calls.find(
      (call) => call.command === 'freenet_timeline_retired_ids_for_labels',
    );
    expect(labelCall?.args?.labels as string[]).toContain(OLD_LABEL);
    expect(fake.readIds).toContain('DYN_OLD_15');
    expect(await screen.findAllByText(OLD_MESSAGE)).toHaveLength(1);

    await act(async () => {
      fake.listener?.([...fake.currentRecords]);
    });
    await act(async () => {
      fake.listener?.([...fake.currentRecords]);
    });
    expect(screen.getAllByText(OLD_MESSAGE)).toHaveLength(1);
    expect(fake.published).toHaveLength(1);
  });
});

describe('TimelineFeed retired migration across the 7-day window (readExistingDayRecords wiring)', () => {
  it('resolves an other-author v4 parent outside the 7-day window via loadDay and migrates own reply', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const OTHER_AUTHOR = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
    const OLD_LABEL = '2026-12-15 00:00:00.000';
    const OLD_CREATED_AT = Date.UTC(2026, 11, 15, 8, 0, 0);
    const REPLY_CREATED_AT = Date.UTC(2026, 11, 28, 10, 0, 0);
    const OLD_B_POST_ID = 'a'.repeat(64);
    const B_V4_ID = 'b'.repeat(64);
    const NEW_REPLY_ID = 'c'.repeat(64);
    const B_MESSAGE = 'B old-day parent post';
    const REPLY_MESSAGE = 'my reply on old-day B post';
    const parentV4 = oldRetiredRecord({
      id: B_V4_ID,
      author: OTHER_AUTHOR,
      name: 'Alice',
      handle: '@alice',
      message: B_MESSAGE,
      created_at: OLD_CREATED_AT,
    });
    const oldBPost = oldRetiredRecord({
      id: OLD_B_POST_ID,
      author: OTHER_AUTHOR,
      name: 'Alice Old',
      handle: '@alice_old',
      message: B_MESSAGE,
      created_at: OLD_CREATED_AT,
    });
    const oldReply = oldRetiredRecord({
      id: 'e'.repeat(64),
      kind: 'reply',
      author: OWNER,
      name: 'Yosia',
      handle: '@yosia',
      message: REPLY_MESSAGE,
      created_at: REPLY_CREATED_AT,
      parent: OLD_B_POST_ID,
      reply_to_copy: {
        id: OLD_B_POST_ID,
        author: OTHER_AUTHOR,
        name: 'Alice Old',
        handle: '@alice_old',
        message: B_MESSAGE,
        created_at: OLD_CREATED_AT,
      },
    });
    fake.peersJoined = true;
    fake.currentRecords = [];
    fake.dynamicIdsByLabel = { [OLD_LABEL]: ['DYN_REPLY_OLD'] };
    fake.retiredStates = { DYN_REPLY_OLD: encodeState([oldBPost, oldReply]) };
    identityStub.signed = resignedRecord({
      id: NEW_REPLY_ID,
      kind: 'reply',
      author: OWNER,
      message: REPLY_MESSAGE,
      created_at: REPLY_CREATED_AT,
      parent: B_V4_ID,
      reply_to_copy: {
        id: B_V4_ID,
        author: OTHER_AUTHOR,
        name: 'Alice Old',
        handle: '@alice_old',
        message: B_MESSAGE,
        created_at: OLD_CREATED_AT,
      },
    });
    const loadDaySpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'loadDay')
      .mockImplementation(async (day: string) =>
        day === '2026-12-15' ? [parentV4] : [],
      );

    render(<TimelineFeed />);
    await waitFor(() => {
      expect(fake.published).toHaveLength(1);
    });

    expect(loadDaySpy).toHaveBeenCalledWith('2026-12-15');
    const replySign = identityStub.signInputs.find(
      (input) => input.kind === 'reply',
    );
    expect(replySign?.parent).toBe(B_V4_ID);
    expect(
      (replySign?.reply_to_copy as { id?: string } | undefined)?.id,
    ).toBe(B_V4_ID);
    expect(fake.published[0]?.id).toBe(NEW_REPLY_ID);
    expect(fake.published[0]?.parent).toBe(B_V4_ID);
    expect(fake.publishedDays).toEqual(['2026-12-15']);
    const done = retiredDoneEvents().at(-1)!;
    expect(done.reSigned).toBe(1);
    expect(done.lostOtherAuthors).toBe(0);
    expect(done.failed).toBe(0);
  });
});

describe('TimelineFeed startup priority + own profile SSOT', () => {
  it('does not start the retired migration until the first live timeline read settles', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    fake.peersJoined = true;
    let releaseSubscribe!: (ok: boolean) => void;
    let captured: ((records: readonly FreenetTimelineRecord[]) => void) | null =
      null;
    vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
      async function (this: FreenetTimelineClient, listener) {
        captured = listener as typeof captured;
        return await new Promise<boolean>((resolve) => {
          releaseSubscribe = resolve;
        });
      },
    );
    render(<TimelineFeed />);
    await waitFor(() => expect(captured).not.toBeNull());

    // Live records paint while the retired sweep has not started at all.
    await act(async () => {
      captured?.([oldRetiredRecord()]);
    });
    expect(await screen.findAllByText(RESTORED_MESSAGE)).toHaveLength(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      ipc.calls.some(
        (call) => call.command === 'freenet_retired_timeline_contract_ids',
      ),
    ).toBe(false);
    expect(fake.readIds).toEqual([]);
    expect(fake.fetchCalls).toBe(0);

    // Only after the live first read settles does the retired migration run.
    await act(async () => {
      releaseSubscribe(true);
    });
    await waitFor(() => {
      expect(
        ipc.calls.some(
          (call) => call.command === 'freenet_retired_timeline_contract_ids',
        ),
      ).toBe(true);
    });
  });

  it('renders own past posts with the latest local profile (never a Kitsune alias) and follows UID edits', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    fake.peersJoined = true;
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yosiakefas');
    const OLD_MESSAGE = 'posta lama dengan nama kitsune';
    render(<TimelineFeed />);
    await waitFor(() => expect(fake.listener).not.toBeNull());

    // Remote record signed with the stale Kitsune alias and no contract profile.
    await act(async () => {
      fake.listener?.([
        oldRetiredRecord({
          id: 'a'.repeat(64),
          name: 'Kitsune-LJSV',
          handle: '@kitsune_ljsv',
          message: OLD_MESSAGE,
          created_at: FIXED_NOW - 5_000,
        }),
      ]);
    });
    const message = await screen.findByText(OLD_MESSAGE);
    const row = message.closest('li');
    expect(row).not.toBeNull();
    await waitFor(() => {
      expect(row?.textContent).toContain('Yoshia Kefasu');
      expect(row?.textContent).toContain('@yosiakefas');
      expect(row?.textContent).not.toContain('Kitsune');
      expect(row?.textContent).not.toContain('kitsune_ljsv');
    });

    // Editing the UID updates every past own post immediately.
    await act(async () => {
      setLocalProfileNameAndUsername('Yoshia Kefasu', 'new_uid');
    });
    await waitFor(() => {
      expect(row?.textContent).toContain('@new_uid');
      expect(row?.textContent).not.toContain('@yosiakefas');
    });
  });
});
