/**
 * Freenet timeline shard layout and pure shard-selection helpers.
 * ---------------------------------------------------------------------------
 * One timeline contract instance holds at most 200 posts and 200 like sets
 * (`MAX_POSTS` / `MAX_LIKE_SETS` in `crates/entei-freenet-contract`). Horizontal
 * scale comes from **shards**: the same contract code with a different
 * `parameters` value (an opaque UTF-8 shard label) has a different contract
 * instance id, so the client reads/writes several contract keys and merges
 * what they hold.
 *
 * Contract key = BLAKE3 of the contract code hash + `parameters` (derived on
 * the Rust side by `ContractInstanceId::from_params_and_code`). The labels and
 * instance ids below are pinned from
 * `crates/entei-freenet-contract/wasm/README.md`:
 *
 *   parameters `""`  (default) → DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk
 *   parameters `"0"`           → GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG
 *   parameters `"1"`           → 2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ
 *
 * The map below is the pinned fallback. At runtime the client resolves each
 * shard's instance id through `freenet_timeline_shard_id` (Tauri command,
 * `label: Option<String>` → contract id string) and only falls back to this
 * map when the command is unavailable (plain browser, older app build).
 *
 * TODO: additional shard labels need a pinned instance id (the code hash +
 * `parameters` derivation needs BLAKE3, which the web bundle does not carry);
 * once the Tauri resolver answers them the label list can grow without a
 * pinned id here.
 * ---------------------------------------------------------------------------
 */

/** Per-contract record cap (`MAX_POSTS` == `MAX_LIKE_SETS` == 200). */
export const FREENET_TIMELINE_SHARD_CAPACITY = 200;

/** Known shard label → contract instance id (see module docs). */
export const FREENET_TIMELINE_SHARD_IDS: Readonly<Record<string, string>> = {
  '': 'DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk',
  '0': 'GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG',
  '1': '2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ',
};

/** Shard labels in read/write order (default first, then "0", "1"). */
export const FREENET_TIMELINE_SHARD_LABELS: readonly string[] = ['', '0', '1'];

export interface TimelineShardDefinition {
  /** Contract `parameters` label (`''` = default shard). */
  label: string;
  /** Contract instance id for this label (contract key). */
  contractId: string;
}

/** The known shards in order, with the default shard optionally overridden. */
export function timelineShards(
  defaultContractId: string = FREENET_TIMELINE_SHARD_IDS[''] as string,
  shardIds: Readonly<Record<string, string>> = FREENET_TIMELINE_SHARD_IDS,
): readonly TimelineShardDefinition[] {
  return FREENET_TIMELINE_SHARD_LABELS.map((label) => ({
    label,
    contractId:
      label === ''
        ? defaultContractId
        : (shardIds[label] ?? FREENET_TIMELINE_SHARD_IDS[label] ?? ''),
  }));
}

/** The instance id for a shard label, or `null` when the label is unknown. */
export function timelineShardContractId(
  label: string,
  shardIds: Readonly<Record<string, string>> = FREENET_TIMELINE_SHARD_IDS,
): string | null {
  if (Object.prototype.hasOwnProperty.call(shardIds, label)) {
    return shardIds[label] as string;
  }
  return Object.prototype.hasOwnProperty.call(FREENET_TIMELINE_SHARD_IDS, label)
    ? (FREENET_TIMELINE_SHARD_IDS[label] as string)
    : null;
}

/** Which collection a write targets. Both share the 200 cap. */
export type TimelineShardKind = 'post' | 'like';

/** Per-shard counts last observed for each collection. */
export interface TimelineShardOccupancy extends TimelineShardDefinition {
  posts: number;
  likes: number;
}

/** Contract cap for the collection a write targets (posts or like sets). */
export function timelineShardLimit(kind: TimelineShardKind): number {
  switch (kind) {
    case 'post':
    case 'like':
      return FREENET_TIMELINE_SHARD_CAPACITY;
  }
}

/**
 * Pick the shard a new record should be written to: the first shard whose
 * target collection has room (< 200). `null` when every known shard is full.
 */
export function resolveWriteShard(
  shards: readonly TimelineShardOccupancy[],
  kind: TimelineShardKind,
): TimelineShardOccupancy | null {
  const limit = timelineShardLimit(kind);
  for (const shard of shards) {
    const count = kind === 'post' ? shard.posts : shard.likes;
    if (count < limit) return shard;
  }
  return null;
}

/**
 * Shards to try for one write, in order: the resolved target and every shard
 * after it (so an `InvalidState` rejection on a shard the cache thought had
 * room falls back to the next shard). Empty when every shard is full.
 */
export function writeShardCandidates(
  shards: readonly TimelineShardOccupancy[],
  kind: TimelineShardKind,
): TimelineShardOccupancy[] {
  const target = resolveWriteShard(shards, kind);
  if (target === null) return [];
  const index = shards.findIndex(
    (shard) =>
      shard.label === target.label && shard.contractId === target.contractId,
  );
  return index === -1 ? [] : shards.slice(index);
}

/** Plain text of an arbitrary thrown/rejected value (never throws). */
function errorText(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error !== null && typeof error === 'object' && 'cause' in error) {
      const cause = (error as { cause?: unknown }).cause;
      return typeof cause === 'string' ? cause : String(cause);
    }
    return String(error);
  } catch {
    return '';
  }
}

/**
 * True when an update rejection means the shard is full (or its state grew
 * past the byte cap): the contract rejects over-cap merges fail-closed with
 * `InvalidState`. The write should be retried on the next shard.
 */
export function isShardFullError(error: unknown): boolean {
  const text = errorText(error);
  return /invalid[-_ ]?state|max[_ ]?posts|max[_ ]?like[_ ]?sets|too many (?:posts|likes?)/i.test(
    text,
  );
}

/**
 * True when a GET rejection means the shard contract is not (yet) hosted —
 * "uncreated", NOT an empty shard. Reading stops without clearing existing
 * data from the shards that did answer.
 */
export function isShardMissingError(error: unknown): boolean {
  const text = errorText(error);
  return /not found|unknown contract|no such contract|not hosted|does not exist/i.test(
    text,
  );
}
