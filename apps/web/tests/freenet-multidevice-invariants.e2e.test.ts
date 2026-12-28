/**
 * E2E multi-device / multi-user invariant suite for the Freenet daily
 * Board+chunk timeline.
 *
 * Drives the REAL `FreenetTimelineClient`, real parsers/mergers, real publish
 * helpers and the real retired-contract migration over a 100% isolated
 * in-memory mock Freenet network (3 users × 5 devices). No real contract,
 * node, network or database is touched.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  InvariantWorld,
  addStandardDevices,
  connectAll,
  probeFutureSchemaVersion,
  probeOldGenerationOtherAuthorTrap,
  publishPostAs,
  runAllScenarios,
  runChaosScan,
  parseCliArgs,
  scanWorldInvariants,
  COLD_LOAD_BUDGET_MS,
  scenarioColdCacheFreshFetchBudget,
  scenarioConcurrentChunkRollover,
  scenarioCoreMultiUser,
  scenarioDeleteAndNoResurrection,
  scenarioLikesUniqueness,
  scenarioOfflineUtcBoundaryAndFreshDevice,
  scenarioProfileChurnAndVersionRollback,
  scenarioPurgeAndMarkerMigration,
  scenarioRealTenMiBCapRollover,
  scenarioRetiredMigrationValidV4,
  scenarioRollbackResilience,
  scenarioUpgradeMixedVersions,
  type ScenarioResult,
} from '../scripts/verify-freenet-invariants';

function expectClean(result: ScenarioResult): void {
  expect(result.violations).toEqual([]);
  expect(result.ok).toBe(true);
}

function perDevice(result: ScenarioResult): Record<string, { posts: number; replies: number; readKind: string }> {
  return (result.details?.perDevice ?? {}) as Record<
    string,
    { posts: number; replies: number; readKind: string }
  >;
}

describe('invariant scanner is strict (not a hollow test)', () => {
  it('flags injected duplicates and missing records', async () => {
    const world = new InvariantWorld(Date.UTC(2026, 11, 26, 12, 0, 0));
    try {
      addStandardDevices(world);
      await connectAll(world);
      await publishPostAs(world, 'A1', 'scanner self-check post', { label: 'self-check' });
      const a1 = world.device('A1');
      await a1.resync();
      const clean = await scanWorldInvariants(world, { pull: false, deviceIds: ['A1'] });
      expect(clean.violations).toEqual([]);

      const saved = a1.lastView;
      const first = saved[0];
      expect(first).toBeDefined();
      // Inject a duplicate of the same record into the device view.
      a1.lastView = [...saved, first as (typeof saved)[number]];
      const dup = await scanWorldInvariants(world, {
        pull: false,
        deviceIds: ['A1'],
      });
      expect(
        dup.violations.some(
          (v) => v.invariant === 'duplicate-id' || v.invariant === 'duplicate-entry',
        ),
      ).toBe(true);

      // Wipe the view -> missing record must be flagged.
      a1.lastView = [];
      const missing = await scanWorldInvariants(world, {
        pull: false,
        deviceIds: ['A1'],
      });
      expect(missing.violations.some((v) => v.invariant === 'missing-record')).toBe(true);
      a1.lastView = saved;

      // Phantom injection on ALL devices at once -> reverse check must be RED.
      const views = new Map<string, typeof saved>();
      const phantom = world.device('A1').signRecord({
        kind: 'post',
        created_at: Date.UTC(2026, 11, 26, 12, 30, 0),
        name: 'Phantom',
        handle: '@phantom',
        message: 'phantom record not in ledger',
        parent: null,
        reply_to_copy: null,
      });
      for (const device of world.devices.values()) {
        views.set(device.id, device.lastView);
        device.lastView = [...device.lastView, phantom];
      }
      const phantomScan = await scanWorldInvariants(world, { pull: false });
      expect(
        phantomScan.violations.some(
          (v) => v.invariant === 'phantom-record' && v.device === 'A1',
        ),
      ).toBe(true);
      for (const device of world.devices.values()) {
        device.lastView = views.get(device.id) ?? [];
      }
    } finally {
      world.dispose();
    }
  });
});

describe('invariants 1–3: multi-user × multi-device core', () => {
  it('keeps every user post/comment across 5 devices with no duplicates or losses (incl. renames + refresh spam)', async () => {
    const result = await scenarioCoreMultiUser();
    expectClean(result);
    const devices = perDevice(result);
    expect(Object.keys(devices).sort()).toEqual(['A1', 'A2', 'B1', 'B2', 'C1']);
    for (const snapshot of Object.values(devices)) {
      expect(snapshot.posts).toBe(3);
      expect(snapshot.replies).toBe(7);
      expect(snapshot.readKind).toBe('ok');
    }
  });
});

describe('invariant 4: concurrent writes / chunk rollover / branch labels', () => {
  it('keeps both same-millisecond concurrent overflow chunks visible on all devices', async () => {
    const result = await scenarioConcurrentChunkRollover();
    expectClean(result);
    const labels = (result.details?.labels ?? []) as string[];
    const rollover = labels.some((label) => label.includes('09:00:10.000'));
    const branch = labels.some((label) => /09:00:10\.000-\d+$/.test(label));
    expect(rollover).toBe(true);
    expect(branch).toBe(true);
  });

  it(
    'rolls over on the REAL 10 MiB capacity and keeps the new record',
    async () => {
      const result = await scenarioRealTenMiBCapRollover();
      expectClean(result);
    },
    30_000,
  );
});

describe('invariant 5: offline queue / UTC day boundary / peers:0 recovery', () => {
  it('flushes 23:59:59 offline posts+comments to the previous UTC day chunk and restores a fresh peers:0 device', async () => {
    const result = await scenarioOfflineUtcBoundaryAndFreshDevice();
    expectClean(result);
    const devices = perDevice(result);
    for (const snapshot of Object.values(devices)) {
      expect(snapshot.posts).toBe(3);
      expect(snapshot.replies).toBe(2);
      expect(snapshot.readKind).toBe('ok');
    }
  });
});

describe('invariant 6: retired contract migration (valid v4 + kasou twins)', () => {
  it('preserves all authors posts/comments and parent links across multi-device migration', async () => {
    const result = await scenarioRetiredMigrationValidV4();
    expectClean(result);
    const devices = perDevice(result);
    for (const snapshot of Object.values(devices)) {
      expect(snapshot.posts).toBe(2);
      expect(snapshot.replies).toBe(2);
    }
  });
});

describe('invariant 7: targeted delete, no collateral loss, no resurrection', () => {
  it('deletes only the spam comment (marker in another chunk) and keeps all other users records', async () => {
    const result = await scenarioDeleteAndNoResurrection();
    expectClean(result);
    const devices = perDevice(result);
    for (const snapshot of Object.values(devices)) {
      expect(snapshot.posts).toBe(2);
      expect(snapshot.replies).toBe(2);
    }
    expect(result.details?.cSpamVisibleOnA1).toBe(false);
  });
});

describe('invariant 7b: delete → purge → no resurrection + migration marker keep', () => {
  it('purges the delete marker, keeps the target hidden, and carries delete/purge markers through retired migration', async () => {
    const result = await scenarioPurgeAndMarkerMigration();
    expectClean(result);
    const devices = perDevice(result);
    for (const snapshot of Object.values(devices)) {
      expect(snapshot.posts).toBe(3);
      expect(snapshot.replies).toBe(2);
    }
  });
});

describe('invariant 8: like uniqueness under concurrent multi-device taps', () => {
  it('converges like count to unique authors (3) on every device', async () => {
    const result = await scenarioLikesUniqueness();
    expectClean(result);
    const likeCounts = (result.details?.likeCounts ?? []) as Array<{
      device: string;
      likes: number;
    }>;
    expect(likeCounts).toHaveLength(5);
    for (const entry of likeCounts) expect(entry.likes).toBe(3);
  });
});

describe('upgrade with mixed versions (v4.2 extra + v4.1 + v4.0)', () => {
  it('keeps old and new version posts/comments across mixed coexistence and full upgrade+restart', async () => {
    const result = await scenarioUpgradeMixedVersions();
    expectClean(result);
    const mixed = (result.details?.mixedPerDevice ?? {}) as Record<
      string,
      { posts: number; replies: number; readKind: string }
    >;
    const upgraded = (result.details?.upgradedPerDevice ?? {}) as Record<
      string,
      { posts: number; replies: number; readKind: string }
    >;
    for (const snapshot of Object.values(mixed)) {
      expect(snapshot.posts).toBe(5);
      expect(snapshot.replies).toBe(4);
      expect(snapshot.readKind).toBe('ok');
    }
    for (const snapshot of Object.values(upgraded)) {
      expect(snapshot.posts).toBe(5);
      expect(snapshot.replies).toBe(4);
      expect(snapshot.readKind).toBe('ok');
    }
  });
});

describe('intentional rollback resilience (v4.2 → v4.1 → v4.0 → v4.2)', () => {
  it('reads v4.2 extra records on rolled-back clients and keeps rollback-written posts/comments unique after re-upgrade', async () => {
    const result = await scenarioRollbackResilience();
    expectClean(result);
    const baseline = (result.details?.baselinePerDevice ?? {}) as Record<
      string,
      { posts: number; replies: number; readKind: string }
    >;
    const final = (result.details?.finalPerDevice ?? {}) as Record<
      string,
      { posts: number; replies: number; readKind: string }
    >;
    for (const snapshot of Object.values(baseline)) {
      expect(snapshot.posts).toBe(4);
      expect(snapshot.replies).toBe(3);
      expect(snapshot.readKind).toBe('ok');
    }
    for (const snapshot of Object.values(final)) {
      expect(snapshot.posts).toBe(6);
      expect(snapshot.replies).toBe(5);
      expect(snapshot.readKind).toBe('ok');
    }
  });
});

describe('invariant 11: cold-cache fresh fetch × 10s budget × all app versions', () => {
  it(
    'boots 18 brand-new devices (2 latency rounds × v4.0/v4.1/v4.2 × A/B/C) and loads every post/comment/like progressively inside the 10s budget',
    async () => {
      const result = await scenarioColdCacheFreshFetchBudget();
      expectClean(result);
      expect(result.details?.budgetMs).toBe(COLD_LOAD_BUDGET_MS);
      expect(result.details?.emptyDays).toHaveLength(6);
      expect(result.details?.expectedPosts).toBe(5);
      expect(result.details?.expectedReplies).toBe(5);
      expect(result.details?.expectedLikes).toBe(3);
      const loads = (result.details?.coldLoads ?? []) as Array<{
        round: string;
        device: string;
        user: string;
        version: string;
        elapsedMs: number;
        simulatedDelayMs: number;
        maxConcurrentRequests: number;
        progressive: boolean;
        emits: number;
        firstEmitMs: number | null;
        completionMs: number;
        firstEmitRecords: number;
        totalVisible: number;
        totalRequests: number;
        completedRequestsAtFirstEmit: number | null;
        visiblePosts: number;
        visibleReplies: number;
        visibleLikes: number;
      }>;
      expect(loads).toHaveLength(18);
      expect(new Set(loads.map((load) => load.version)).size).toBe(3);
      expect(new Set(loads.map((load) => load.user)).size).toBe(3);
      expect(new Set(loads.map((load) => load.round))).toEqual(new Set(['lan', 'wan']));
      for (const load of loads) {
        expect(load.progressive).toBe(true);
        expect(load.firstEmitMs).not.toBeNull();
        expect(Number(load.firstEmitMs)).toBeLessThan(load.completionMs);
        expect(load.completedRequestsAtFirstEmit).not.toBeNull();
        expect(Number(load.completedRequestsAtFirstEmit)).toBeLessThan(load.totalRequests);
        expect(load.emits).toBeGreaterThanOrEqual(2);
        expect(load.firstEmitRecords).toBeLessThan(load.totalVisible);
        expect(load.elapsedMs).toBeLessThanOrEqual(COLD_LOAD_BUDGET_MS);
        expect(load.simulatedDelayMs).toBeLessThanOrEqual(COLD_LOAD_BUDGET_MS);
        expect(load.maxConcurrentRequests).toBeGreaterThanOrEqual(2);
        expect(load.visiblePosts).toBe(5);
        expect(load.visibleReplies).toBe(5);
        expect(load.visibleLikes).toBe(3);
      }
    },
    30_000,
  );
});

describe('invariant 12: mock profile churn × placeholder eradication × version rollback', () => {
  it(
    'rotates A/B/C profiles 6 times across v4.2→v4.1→v4.0→v4.2 with zero placeholder leaks, latest-profile convergence and zero duplicate/loss',
    async () => {
      const result = await scenarioProfileChurnAndVersionRollback();
      expectClean(result);
      expect(result.details?.profileUpdates).toBe(18);
      expect(result.details?.cycles).toBe(6);
      expect(result.details?.postIds).toBe(11);
      expect(result.details?.replyIds).toBe(8);
      expect(result.details?.likeIds).toBe(3);
      expect(result.details?.nullContractTolerated).toBe(true);
      const devices = perDevice(result);
      expect(Object.keys(devices).sort()).toEqual(['A1', 'A2', 'B1', 'B2', 'C1']);
      for (const snapshot of Object.values(devices)) {
        expect(snapshot.posts).toBe(11);
        expect(snapshot.replies).toBe(8);
        expect(snapshot.readKind).toBe('ok');
      }
    },
    30_000,
  );
});

describe('honest forward-compat / migration gap probes', () => {
  it('reads a higher schema_version chunk forward-compatibly on every app version (rollback resilience)', async () => {
    const gap = await probeFutureSchemaVersion();
    expect(gap.id).toBe('future-schema-version-rejected');
    expect(gap.detected).toBe(false);
    expect(gap.severity).toBe('info');
    // Structural verdict (no evidence-string parsing).
    expect(gap.observed.eb2Compressed).toBe(true);
    expect(gap.observed.blockSchemaVersion).toBe(2);
    expect(gap.observed.eb2ReadKind).toBe('ok');
    expect(gap.observed.eb2ReadRecords).toBe(1);
    expect(gap.observed.parseKind).toBe('ok');
    expect(gap.observed.parsedRecords).toBe(1);
    expect(gap.observed.unknownFieldAccepted).toBe(true);
    expect(gap.observed.readKinds).toEqual({ C1: 'ok', B1: 'ok', A1: 'ok' });
    expect(gap.observed.visibleCounts).toEqual({ C1: 1, B1: 1, A1: 1 });
  });

  it('resolves an old-id reply on another author old-id parent once the parent author device migrates (0 loss)', async () => {
    const { gap, details } = await probeOldGenerationOtherAuthorTrap();
    expect(gap.id).toBe('old-id-other-author-loss');
    expect(gap.detected).toBe(false);
    expect(gap.severity).toBe('info');
    // Kasou twin blocks collapse to ONE post; B's post survives via B's own
    // device; C's reply on B's old-id post is parent-remapped to B's new v4 id
    // with zero loss (and stays unmarked/retrying before B migrates).
    expect(details.twinCount).toBe(1);
    expect(details.bPostCount).toBe(1);
    expect(details.cReplyCount).toBe(1);
    expect(details.cReplyParentOk).toBe(true);
    expect(details.cEarlyReplyCount).toBe(0);
    expect(Number(details.cEarlyFailed)).toBeGreaterThan(0);
    expect(details.cEarlyContractsDone).toBe(0);
    // A single device cannot re-sign other authors without their secret keys.
    expect(Number(details.singleLostOther)).toBeGreaterThan(0);
    // Structural mirror on gap.observed (verdict is structural, not textual).
    expect(gap.observed.twinCount).toBe(1);
    expect(gap.observed.bPostCount).toBe(1);
    expect(gap.observed.cReplyCount).toBe(1);
    expect(gap.observed.cReplyParentOk).toBe(true);
    expect(gap.observed.cEarlyReplyCount).toBe(0);
    expect(Number(gap.observed.cEarlyFailed)).toBeGreaterThan(0);
    expect(gap.observed.cEarlyContractsDone).toBe(0);
  });
});

describe('deterministic chaos seeds (shuffled order, partitions, restarts)', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`keeps all invariants for chaos seed ${seed}`, async () => {
      const result = await runChaosScan(seed, { steps: 50 });
      expectClean(result);
    });
  }
});

describe('aggregate runner report', () => {
  it(
    'runs all scenarios + chaos with zero invariant violations',
    async () => {
      const report = await runAllScenarios({ seeds: 1, steps: 30 });
    expect(report.totalViolations).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.gapsDetected).toBe(0);
    expect(report.scenarios.length).toBe(12);
    expect(report.chaos.every((entry) => entry.ok)).toBe(true);
    expect(report.gaps.filter((gap) => gap.detected)).toEqual([]);
      expect(report.gaps.map((gap) => gap.id).sort()).toEqual([
        'future-schema-version-rejected',
        'old-id-other-author-loss',
      ]);
    },
    30_000,
  );
});

describe('strict single-shot build gate contract', () => {
  it('rejects removed watch/interval and bypass flags as unknown options', () => {
    expect(() => parseCliArgs(['--watch'])).toThrow(/unknown option/);
    expect(() => parseCliArgs(['--interval', '30'])).toThrow(/unknown option/);
    expect(() => parseCliArgs(['--allow-gaps'])).toThrow(/unknown option/);
  });

  it('accepts the remaining strict flags', () => {
    expect(parseCliArgs([])).toEqual({
      seeds: 5,
      seedStart: 1,
      steps: 60,
      json: false,
      chaosOnly: false,
    });
    expect(parseCliArgs(['--json', '--seeds', '3', '--steps', '10'])).toEqual({
      seeds: 3,
      seedStart: 1,
      steps: 10,
      json: true,
      chaosOnly: false,
    });
  });

  it('wires the invariant scan before astro build with && in package.json', () => {
    const pkgText = readFileSync(
      new URL('../package.json', import.meta.url),
      'utf8',
    );
    const pkg = JSON.parse(pkgText) as { scripts: Record<string, string> };
    // Exact script string: catches `|| true` bypasses and weakened scan args
    // like `--seeds 1`; the scan must run strictly before astro via &&.
    expect((pkg.scripts.build ?? '').trim()).toBe(
      'bun scripts/verify-freenet-invariants.ts && bun ../../node_modules/astro/bin/astro.mjs build',
    );
  });

  it('exits non-zero (2) as a real process when passed a removed flag', () => {
    const webDir = fileURLToPath(new URL('..', import.meta.url));
    const result = spawnSync(
      'bun',
      ['scripts/verify-freenet-invariants.ts', '--watch'],
      { cwd: webDir, encoding: 'utf8' },
    );
    expect(result.status).toBe(2);
  });
});
