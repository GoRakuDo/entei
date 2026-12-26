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
 *   parameters `""`  (default) → GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j
 *   parameters `"0"`           → 35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC
 *   parameters `"1"`           → HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1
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
  '': 'GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j',
  '0': '35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC',
  '1': 'HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1',
};

/**
 * Retired timeline contract instances whose state is replayed into the current
 * shard layout when the node can still serve them. Older v3 contracts share the
 * wire format and signing domain with the current contract, so their records
 * are re-published verbatim; v2 (`CLjr…`) is read as a bare array and only this
 * device's own posts can be re-signed for v3.
 *
 * Includes every retired key rotation:
 * - v2/v1: `CLjr…`, `97mr…`, `2CPE…`, `E9wb…`
 * - v3: `E6Zh…`
 * - v3 + comments_enabled (previous rotations): `DYJf…`/`GT7n…`/`2cwE…`,
 *   `CW7m…`/`2FxSf…`/`Eype2…` and `AA18…`/`7f5j…`/`5kK1…`
 */
export const FREENET_RETIRED_TIMELINE_CONTRACT_IDS: readonly string[] = [
  'E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ',
  'CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi',
  '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  '2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby',
  'E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu',
  'DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk',
  'GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG',
  '2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ',
  'CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo',
  '2FxSfNkzEdbLsHhWBzPwM71hoxNBmvW9Wb64N85FarUH',
  'Eype2zDXb1EaTs1fcNjeqV9aisaC6qRnVJJrSswE8d3U',
  'AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6',
  '7f5jZExqDLhX3NLRfKrMxaUaqMLWbyehWFKV86qBShYM',
  '5kK13c5U2Lhp2nqAsREe5zJuENQdkVmzwjuaTWcw3yUX',
];

/** Shard labels in read/write order (default first, then "0", "1"). */
export const FREENET_TIMELINE_SHARD_LABELS: readonly string[] = ['', '0', '1'];

export interface TimelineShardDefinition {
  /** Contract `parameters` label (`''` = default shard). */
  label: string;
  /** Contract instance id for this label (contract key). */
  contractId: string;
}

/**
 * Shard labels to read/write, in order: the pinned `['', '0', '1']` first, then
 * any extra labels a runtime-resolved map carries (so a directory shard list
 * longer than the pinned fallback still works without a rebuild).
 */
export function timelineShardLabels(
  shardIds: Readonly<Record<string, string>> = FREENET_TIMELINE_SHARD_IDS,
): readonly string[] {
  const labels = [...FREENET_TIMELINE_SHARD_LABELS];
  for (const label of Object.keys(shardIds)) {
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

export interface TimelineShardsOptions {
  /**
   * Use ONLY the labels present in `shardIds` (plus the default `''`) — never
   * fill missing labels from the pinned fallback map. A directory (案内板) that
   * declares fewer shards than the pinned constants must be respected exactly.
   */
  exact?: boolean;
}

/** The known shards in order, with the default shard optionally overridden. */
export function timelineShards(
  defaultContractId: string = FREENET_TIMELINE_SHARD_IDS[''] as string,
  shardIds: Readonly<Record<string, string>> = FREENET_TIMELINE_SHARD_IDS,
  options: TimelineShardsOptions = {},
): readonly TimelineShardDefinition[] {
  if (options.exact === true) {
    const labels = Object.keys(shardIds);
    if (!labels.includes('')) labels.unshift('');
    return labels.map((label) => ({
      label,
      contractId:
        label === ''
          ? defaultContractId
          : (shardIds[label] ?? ''),
    }));
  }
  return timelineShardLabels(shardIds).map((label) => ({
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
  const resolved = shardIds[label];
  if (typeof resolved === 'string' && resolved.length > 0) return resolved;
  const pinned = FREENET_TIMELINE_SHARD_IDS[label];
  return typeof pinned === 'string' && pinned.length > 0 ? pinned : null;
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
 * True when an update rejection could mean the shard is full: the contract
 * rejects fail-closed with `InvalidState` (the real node wording is
 * `ContractError::InvalidState` / "trying to read an invalid state") and
 * capacity overflow also surfaces as `InvalidState` with a capacity reason.
 * A caller may try the next shard candidate, but must call
 * [`isShardCapacityError`] before marking the shard permanently full — a bare
 * generic `InvalidState` (malformed delta etc.) must not stick.
 */
export function isShardFullError(error: unknown): boolean {
  const text = errorText(error);
  return /invalid[-_ ]?state|max[_ ]?posts|max[_ ]?like[_ ]?sets|max[_ ]?state[_ ]?bytes|too many (?:posts|likes?)|state (?:size )?(?:cap|limit|too large|exceed)|byte cap|over (?:the )?cap|capacity/i.test(
    text,
  );
}

/**
 * True ONLY when the rejection is confirmed to be a capacity overflow (max
 * posts / max like sets / state byte cap / too many …). Only then is it safe
 * to mark the shard full for the rest of the session.
 */
export function isShardCapacityError(error: unknown): boolean {
  const text = errorText(error);
  return /max[_ ]?posts|max[_ ]?like[_ ]?sets|max[_ ]?state[_ ]?bytes|too many (?:posts|likes?)|state (?:size )?(?:cap|limit|too large|exceed)|byte cap|over (?:the )?cap|capacity/i.test(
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
