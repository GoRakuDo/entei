'use client';

/**
 * FreenetShareCard — /settings/ General (Umum) page, Freenet share size card.
 * ---------------------------------------------------------------------------
 * One numeric row, laid out with the platform's standard settings row classes
 * (`entei-module-field`), matching every other settings card. The value is the
 * percentage of free storage shared with the local Freenet node.
 *
 * Persistence is immediate (no Save button), like every other settings control:
 * each valid edit writes through `freenet-share-prefs` (localStorage + the
 * desktop SQLite mirror). A value typed below 0.1 clamps up on commit (blur /
 * Enter), and the spinner's `min` stops it going lower in the first place.
 * The change takes effect the next time the Freenet node starts.
 * ---------------------------------------------------------------------------
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { Share2 } from 'lucide-react';
import { Input } from '@/components/player/ui/input';
import {
  FREENET_SHARE_PCT_DEFAULT,
  FREENET_SHARE_PCT_MAX,
  FREENET_SHARE_PCT_MIN,
  clampFreenetSharePct,
  readFreenetSharePct,
  writeFreenetSharePct,
} from '@/features/settings/freenet-share-prefs';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';
import { readPendingFreenetPublishes } from '@/features/timeline/freenet-timeline';
import {
  readFreenetTransportStatus,
  type FreenetTransportStatus,
} from '@/features/timeline/freenet-transport-status';

export interface FreenetShareCopy {
  title: string;
  sizeLabel: string;
  sizeDescription: string;
  statusTitle: string;
  statusOnline: string;
  statusOffline: string;
  statusPeers: string;
  statusPending: string;
  statusLastPublish: string;
  statusNever: string;
  statusFailed: string;
}

/** Result of `freenet_node_status` (native-encoding node diagnostics probe). */
interface NodeStatusView {
  online: boolean;
  peers: number;
  error: string | null;
}

function parseNodeStatus(raw: unknown): NodeStatusView | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.online !== 'boolean' || typeof record.peers !== 'number') {
    return null;
  }
  return {
    online: record.online,
    peers: record.peers,
    error: typeof record.error === 'string' ? record.error : null,
  };
}

function formatLastPublish(
  status: FreenetTransportStatus,
  dict: FreenetShareCopy,
): string {
  if (status.lastPublishAt === null) return dict.statusNever;
  const time = new Date(status.lastPublishAt).toLocaleTimeString();
  if (status.lastPublishOk === true) return time;
  const reason = (status.lastPublishError ?? '').slice(0, 80);
  return reason.length > 0
    ? `${time} (${dict.statusFailed}: ${reason})`
    : `${time} (${dict.statusFailed})`;
}

export function FreenetShareCard({ dict }: { dict: FreenetShareCopy }) {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  const [value, setValue] = useState<number>(FREENET_SHARE_PCT_DEFAULT);
  const [draft, setDraft] = useState<string>(String(FREENET_SHARE_PCT_DEFAULT));
  const [nodeStatus, setNodeStatus] = useState<NodeStatusView | null>(null);
  const [transport, setTransport] = useState<FreenetTransportStatus>(() =>
    readFreenetTransportStatus(),
  );
  const [pendingCount, setPendingCount] = useState<number>(0);

  /* Seed the persisted value on mount (web cache / desktop DB-seeded cache). */
  useEffect(() => {
    const saved = readFreenetSharePct();
    setValue(saved);
    setDraft(String(saved));
  }, []);

  /*
   * Small debug row: node online / peers (Rust diagnostics probe), pending
   * publish queue and the last publish outcome (localStorage). Polls while the
   * settings page is open so a join/publish failure is visible here instead of
   * only in the trace file.
   */
  useEffect(() => {
    let cancelled = false;
    const refreshLocal = () => {
      setTransport(readFreenetTransportStatus());
      let pending = 0;
      try {
        pending = readPendingFreenetPublishes().length;
      } catch {
        pending = 0;
      }
      setPendingCount(pending);
    };
    refreshLocal();
    if (!isTauri()) return;
    const poll = async () => {
      try {
        const raw = await tracedInvoke('freenet_node_status');
        if (!cancelled) setNodeStatus(parseNodeStatus(raw));
      } catch {
        if (!cancelled) setNodeStatus(null);
      }
      if (!cancelled) refreshLocal();
    };
    void poll();
    const timer = setInterval(() => void poll(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  /**
   * Commit the draft: parse, clamp into range, persist, and show the clamped
   * number so the field never displays a value that was not saved.
   */
  const commit = useCallback(
    (raw: string) => {
      const parsed = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(parsed)) {
        setDraft(String(value));
        return;
      }
      const saved = writeFreenetSharePct(parsed);
      setValue(saved);
      setDraft(String(saved));
    },
    [value],
  );

  return (
    <section className="entei-settings-section-card entei-settings-section-card--freenet-share">
      <h3 className="entei-settings-label">
        <Share2 aria-hidden="true" />
        <span>{dict.title}</span>
      </h3>

      <div className="entei-module-field">
        <div className="entei-module-field-text">
          <label className="entei-module-field-label" htmlFor={inputId}>
            {dict.sizeLabel}
          </label>
          <p className="entei-module-field-description" id={hintId}>
            {dict.sizeDescription}
          </p>
        </div>
        <div className="entei-module-field-control">
          <Input
            id={inputId}
            type="number"
            className="entei-module-input entei-module-input--number"
            value={draft}
            min={FREENET_SHARE_PCT_MIN}
            max={FREENET_SHARE_PCT_MAX}
            step={0.01}
            inputMode="decimal"
            aria-describedby={hintId}
            onChange={(event) => {
              const raw = event.target.value;
              setDraft(raw);
              const parsed = Number(raw);
              /* Save live only while the draft is already in range; an
                 out-of-range draft (0.05, 150, "0.") waits for commit so
                 typing 0.15 does not get clamped to 0.1 mid-keystroke. */
              if (
                raw.trim() !== '' &&
                Number.isFinite(parsed) &&
                parsed >= FREENET_SHARE_PCT_MIN &&
                parsed <= FREENET_SHARE_PCT_MAX
              ) {
                const saved = writeFreenetSharePct(clampFreenetSharePct(parsed));
                setValue(saved);
              }
            }}
            onBlur={(event) => commit(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commit(event.currentTarget.value);
            }}
          />
        </div>
      </div>

      <div className="entei-module-field">
        <div className="entei-module-field-text">
          <span className="entei-module-field-label">{dict.statusTitle}</span>
          <p className="entei-module-field-description">
            {nodeStatus === null
              ? '—'
              : nodeStatus.online
                ? dict.statusOnline
                : dict.statusOffline}
            {' · '}
            {dict.statusPeers} {nodeStatus?.peers ?? 0}
            {' · '}
            {dict.statusPending} {pendingCount}
            {' · '}
            {dict.statusLastPublish} {formatLastPublish(transport, dict)}
          </p>
        </div>
      </div>
    </section>
  );
}
