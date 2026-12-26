/**
 * Local activity record — fail-soft wiring for
 * `docs/FREENET_ACTIVITY_AND_DECAY.md` §2.3.
 * ---------------------------------------------------------------------------
 * The local DB keeps a durable, never-pruned record of what this device saw
 * and did: post views, likes/comments given or received, and the local-id ↔
 * wire-id correspondence. Only ID · time · kind are stored (no body text).
 *
 * Every helper is fail-soft: outside Tauri, or on an older app build whose
 * database plugin does not expose the command yet, it resolves `false` and
 * never throws — the feed keeps working exactly as before.
 * ---------------------------------------------------------------------------
 */

import { tracedInvoke } from '@/features/trace/trace-logger';
import { isTauri } from '@/features/player/tauri-bridge';

export type FreenetReactionKind = 'like' | 'comment';
export type FreenetReactionDirection = 'given' | 'received';

/** One like/comment observation to record locally (§2.3). */
export interface RecordReactionInput {
  /** Contract-side record id the reaction targets. */
  targetWireId: string;
  kind: FreenetReactionKind;
  direction: FreenetReactionDirection;
  /** The other party's author id, when known. */
  authorId?: string | null;
  /** Observation time (epoch ms); omitted → Rust stamps `now`. */
  createdAt?: number;
}

export interface FreenetActivityDeps {
  /** Injectable `tracedInvoke` (tests). */
  invokeCommand?: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Whether the Tauri runtime is present (tests). */
  runtimeAvailable?: () => boolean;
}

function commandRunner(
  deps: FreenetActivityDeps,
): ((command: string, args?: Record<string, unknown>) => Promise<unknown>) | null {
  const available = deps.runtimeAvailable ?? isTauri;
  if (!available()) return null;
  return (
    deps.invokeCommand ??
    ((command, args) => tracedInvoke(command, args))
  );
}

/** Record that this device opened a post's detail view. Never throws. */
export async function recordTimelineViewDb(
  postId: string,
  deps: FreenetActivityDeps = {},
): Promise<boolean> {
  if (postId.length === 0) return false;
  const run = commandRunner(deps);
  if (run === null) return false;
  try {
    await run('plugin:database|db_record_timeline_view', { postId });
    return true;
  } catch {
    return false;
  }
}

/** Record one like/comment given or received. Never throws. */
export async function recordTimelineReactionDb(
  input: RecordReactionInput,
  deps: FreenetActivityDeps = {},
): Promise<boolean> {
  if (input.targetWireId.length === 0) return false;
  const run = commandRunner(deps);
  if (run === null) return false;
  const args: Record<string, unknown> = {
    targetWireId: input.targetWireId,
    kind: input.kind,
    direction: input.direction,
  };
  if (input.authorId !== undefined && input.authorId !== null) {
    args.authorId = input.authorId;
  }
  if (input.createdAt !== undefined) args.createdAt = input.createdAt;
  try {
    await run('plugin:database|db_record_reaction', args);
    return true;
  } catch {
    return false;
  }
}

/** Bind a local row id to its contract wire id. Never throws. */
export async function recordWireIdMapDb(
  localId: string,
  wireId: string,
  authorId?: string | null,
  deps: FreenetActivityDeps = {},
): Promise<boolean> {
  if (localId.length === 0 || wireId.length === 0 || localId === wireId) {
    return false;
  }
  const run = commandRunner(deps);
  if (run === null) return false;
  const args: Record<string, unknown> = { localId, wireId };
  if (authorId !== undefined && authorId !== null) args.authorId = authorId;
  try {
    await run('plugin:database|db_upsert_wire_id_map', args);
    return true;
  } catch {
    return false;
  }
}
