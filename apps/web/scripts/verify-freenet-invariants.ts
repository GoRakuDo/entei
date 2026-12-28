/**
 * Entei Freenet multi-device / multi-user invariant verifier.
 * ---------------------------------------------------------------------------
 * Runs a 100% isolated in-memory mock Freenet network (Board set-union CRDT +
 * append-only EB2/brotli chunk blocks with the REAL stored-state 10 MiB cap,
 * tag=1 brotli-only deltas, duplicate-id and delete/purge validation) and
 * drives the REAL `FreenetTimelineClient`, real parsers
 * (`parseFreenetTimelineStateDetailed`, `parseFreenetBoardStateDetailed`,
 * `parseFreenetTimelineRecord`), real publish helpers, real merge/projection
 * helpers (`mergeTimelineRecords`, `freenetRecordWins`,
 * `freenetDeleteIsAuthorized`, `freenetPurgeIsAuthorized`, `mergeFeedPosts`,
 * `mergeThreadComments`, `repliesByParent`, `summarizeRecordLikes`) and the
 * real retired-contract migration (`migrateRetiredContractsToCurrent`).
 * EB2 blocks are compressed/decompressed with node:zlib brotli q5 / lgwin 22
 * exactly like the native contract delta encoder + stored-state decoder.
 *
 * Nothing here touches a real contract, node, network or database.
 *
 * Usage:
 *   bun scripts/verify-freenet-invariants.ts
 *   bun scripts/verify-freenet-invariants.ts --json
 *   bun scripts/verify-freenet-invariants.ts --chaos-only --seed 3 --seeds 1 --steps 50
 *   bun scripts/verify-freenet-invariants.ts --seeds 20 --steps 120
 *
 * Single-shot build gate: exit code is 1 when any invariant violation OR any
 * detected known gap is present, printing the seed and reproducible command.
 * There is no watch mode and no bypass flag; unknown options exit 2.
 */

import { createHash } from 'node:crypto';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
} from 'node:zlib';
import {
  ContractKey,
  type DisconnectRequest,
  type GetRequest,
  type ResponseHandler,
  type SubscribeRequest,
  type UpdateData,
  type UpdateRequest,
} from '@freenetorg/freenet-stdlib';
import {
  FREENET_OWNER_AUTHOR_ID,
  FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH,
  FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES,
  FREENET_TIMELINE_MAX_STATE_BYTES,
  FreenetTimelineClient,
  createLocalStoragePendingStore,
  enqueuePendingFreenetRecord,
  extractUpdateBytes,
  freenetDeleteIsAuthorized,
  freenetPurgeIsAuthorized,
  freenetRecordToTimelinePost,
  freenetRecordWins,
  isValidChunkLabel,
  mergeFeedPosts,
  mergeThreadComments,
  mergeTimelineRecords,
  nextChunkLabel,
  parseFreenetBoardStateDetailed,
  parseFreenetTimelineRecord,
  parseFreenetTimelineStateDetailed,
  recentUtcDays,
  publishTimelineDelete,
  publishTimelineLike,
  publishTimelinePost,
  publishTimelinePurge,
  publishTimelineReply,
  repliesByParent,
  sortChunkLabels,
  summarizeRecordLikes,
  utcDayLabel,
  chunkLabelForMs,
  initialChunkLabel,
  type FreenetConnection,
  type FreenetPendingStore,
  type FreenetReplyToCopy,
  type FreenetTimelineRecord,
  type FreenetTimelineState,
  type SignTimelineRecordInput,
  type TimelineContractResolver,
} from '../src/features/timeline/freenet-timeline';
import {
  FREENET_DAILY_MIGRATION_BUCKET,
  FREENET_LEGACY_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateRetiredContractsToCurrent,
  type FreenetMigrationStore,
  type MigrateRetiredContractsResult,
  type RetiredStateRead,
} from '../src/features/timeline/freenet-migration';
import {
  FreenetProfileClient,
  isEmptyFreenetProfileState,
  isPlaceholderHandle,
  isPlaceholderName,
  normalizeProfileDisplay,
  parseFreenetProfileState,
  postDisplay,
  profileDisplayFrom,
  resolveFeedProfiles,
  type CachedFreenetProfile,
  type FreenetProfile,
  type ProfileDisplay,
} from '../src/features/timeline/freenet-profile';
import { utf8Length } from '../src/features/timeline/freenet-limits';

/* ------------------------------------------------------------------------ */
/* Shared types                                                              */
/* ------------------------------------------------------------------------ */

export type UserId = 'A' | 'B' | 'C';
export type VersionTag = 'v4.0' | 'v4.1' | 'v4.2';
export type SigningMode = 'current' | 'old-id';

export interface UserPersona {
  id: UserId;
  authorId: string;
  pubkey: string;
  initialName: string;
  initialHandle: string;
  latestName: string;
  latestHandle: string;
}

/** User A is the embedded owner identity (moderator). B/C are regular users. */
export const USERS: Record<UserId, UserPersona> = {
  A: {
    id: 'A',
    authorId: FREENET_OWNER_AUTHOR_ID,
    pubkey: 'aa'.repeat(38),
    initialName: 'Kitsune-LJSV',
    initialHandle: '@kitsune_ljsv',
    latestName: 'Yoshia Kefasu',
    latestHandle: '@yosiakefas',
  },
  B: {
    id: 'B',
    authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
    pubkey: 'bb'.repeat(38),
    initialName: 'Alice',
    initialHandle: '@alice',
    latestName: 'Alice Sato',
    latestHandle: '@alice_sato',
  },
  C: {
    id: 'C',
    authorId: '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3',
    pubkey: 'cc'.repeat(38),
    initialName: 'Bob',
    initialHandle: '@bob',
    latestName: 'Bob',
    latestHandle: '@bob',
  },
};

export const STANDARD_DEVICE_IDS = ['A1', 'A2', 'B1', 'B2', 'C1'] as const;

export const STANDARD_DEVICES: ReadonlyArray<{
  id: string;
  user: UserId;
  version: VersionTag;
}> = [
  { id: 'A1', user: 'A', version: 'v4.2' },
  { id: 'A2', user: 'A', version: 'v4.2' },
  { id: 'B1', user: 'B', version: 'v4.1' },
  { id: 'B2', user: 'B', version: 'v4.2' },
  { id: 'C1', user: 'C', version: 'v4.0' },
];

export interface Violation {
  invariant: string;
  device?: string;
  detail: string;
}

export interface GapFinding {
  id: string;
  title: string;
  severity: 'high' | 'medium' | 'info';
  detected: boolean;
  evidence: string;
  /** Structural measurement backing the verdict (no string parsing). */
  observed: Record<string, unknown>;
}

export interface ScenarioResult {
  name: string;
  ok: boolean;
  violations: Violation[];
  findings: string[];
  gaps: GapFinding[];
  details?: Record<string, unknown>;
}

/* ------------------------------------------------------------------------ */
/* Deterministic hashing / id derivation (mirrors contract v4 semantics)     */
/* ------------------------------------------------------------------------ */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function sha256HexBytes(bytes: readonly number[]): string {
  return createHash('sha256').update(Uint8Array.from(bytes)).digest('hex');
}

function u32be(value: number): number[] {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
}

function u64be(value: number): number[] {
  const big = BigInt(Math.max(0, Math.trunc(value)));
  const out: number[] = [];
  for (let shift = 56n; shift >= 0n; shift -= 8n) {
    out.push(Number((big >> shift) & 0xffn));
  }
  return out;
}

function lp(text: string): number[] {
  const bytes = Array.from(textEncoder.encode(text));
  return [...u32be(bytes.length), ...bytes];
}

const ID_DOMAIN = 'entei timeline id v4';
const LEGACY_ID_DOMAIN = 'entei timeline id v3';
const SIGN_DOMAIN_CURRENT = 'entei timeline v4';
const SIGN_DOMAIN_LEGACY = 'entei timeline v3';

/**
 * v4 canonical logical id: derived ONLY from immutable fields. Mutable display
 * fields (name/handle/extra/reply_to_copy) are excluded, so renames, re-signs
 * and cross-device retries collapse to ONE id. The real contract uses blake3;
 * Bun has no blake3 built in, so this harness uses SHA-256 over the exact same
 * domain-separated length-prefixed payload. Determinism and collision
 * properties under test are identical.
 */
function lpBuf(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
}

function u64beBuf(value: number): Buffer {
  const big = BigInt(Math.max(0, Math.trunc(value)));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(big);
  return buf;
}

export function canonicalLogicalId(
  kind: string,
  author: string,
  parent: string | null,
  created_at: number,
  message: string,
): string {
  const parts: Buffer[] = [
    Buffer.from(ID_DOMAIN, 'utf8'),
    lpBuf(kind),
    lpBuf(author),
    lpBuf(parent ?? ''),
  ];
  if (kind === 'post' || kind === 'reply') {
    parts.push(u64beBuf(created_at), lpBuf(message));
  }
  return createHash('sha256').update(Buffer.concat(parts)).digest('hex');
}

/** Pre-immutable-id generation: display name/handle were part of the id. */
export function legacyLogicalId(
  kind: string,
  author: string,
  parent: string | null,
  created_at: number,
  message: string,
  name: string,
  handle: string,
): string {
  const buf = [
    ...Array.from(textEncoder.encode(LEGACY_ID_DOMAIN)),
    ...lp(kind),
    ...lp(author),
    ...lp(parent ?? ''),
    ...lp(name),
    ...lp(handle),
  ];
  if (kind === 'post' || kind === 'reply') {
    buf.push(...u64be(created_at), ...lp(message));
  }
  return sha256HexBytes(buf);
}

function signingPayload(record: FreenetTimelineRecord): string {
  return JSON.stringify({
    id: record.id,
    kind: record.kind,
    author: record.author,
    name: record.name,
    handle: record.handle,
    message: record.message,
    created_at: record.created_at,
    parent: record.parent,
    reply_to_copy: record.reply_to_copy,
    comments_enabled: record.comments_enabled ?? null,
    extra: record.extra ?? null,
    pubkey: record.pubkey,
  });
}

function signatureForDomain(
  domain: string,
  record: FreenetTimelineRecord,
): string {
  return createHash('sha256')
    .update(
      Buffer.concat([
        Buffer.from(domain, 'utf8'),
        Buffer.from([0]),
        Buffer.from(signingPayload(record), 'utf8'),
      ]),
    )
    .digest('hex');
}

/** True iff a record passes the CURRENT rules (shape, v4 id, v4 signature). */
export function isRecordValidUnderCurrentRules(value: unknown): boolean {
  const parsed = parseFreenetTimelineRecord(value);
  if (parsed === null) return false;
  const expectedId = canonicalLogicalId(
    parsed.kind,
    parsed.author,
    parsed.parent,
    parsed.created_at,
    parsed.message,
  );
  if (parsed.id !== expectedId) return false;
  return parsed.sig === signatureForDomain(SIGN_DOMAIN_CURRENT, parsed);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/* ------------------------------------------------------------------------ */
/* Deterministic contract instance ids + memory KV                           */
/* ------------------------------------------------------------------------ */

/** Deterministic valid 32-byte base58 contract id per label (same as tests). */
export function fakeInstanceId(label: string): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let hash = 2166136261;
  const bytes: number[] = [];
  // Fold the ENTIRE label for every byte: chunk labels share long prefixes
  // (`2026-12-26 17:00:00.000`) and only differ in their suffix (`-1`, `-2`),
  // so hashing only the first 32 chars would collide distinct chunks.
  for (let i = 0; i < 32; i += 1) {
    for (let j = 0; j < label.length; j += 1) {
      hash ^= label.charCodeAt(j) + i * 131;
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    bytes.push((hash >>> 8) & 0xff);
  }
  // Standard base58 encode preserving leading zero bytes ('1'), so the result
  // always decodes back to EXACTLY 32 bytes (ContractKey rejects other sizes).
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i] as number;
    for (let j = 0; j < digits.length; j += 1) {
      carry += (digits[j] as number) * 256;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += alphabet[digits[i] as number];
  }
  return out;
}

function contractKeyHex(key: unknown): string | null {
  if (key === null || key === undefined) return null;
  try {
    const raw = (key as { bytes?: () => unknown }).bytes?.();
    if (raw === null || raw === undefined) return null;
    return Array.from(raw as Iterable<number>)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function instanceKeyHex(contractId: string): string {
  const bytes = ContractKey.fromInstanceId(contractId).bytes();
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function encodeJson(value: unknown): number[] {
  return Array.from(textEncoder.encode(JSON.stringify(value)));
}

function decodeText(bytes: readonly number[]): string {
  return textDecoder.decode(Uint8Array.from(bytes));
}

/* ------------------------------------------------------------------------ */
/* Real EB2 brotli block encoding / decoding (mirrors contract v4)           */
/* ------------------------------------------------------------------------ */

const EB2_MAGIC = [0x45, 0x42, 0x32] as const; // b"EB2"
const EB2_BLOCK_TAG_RAW = 0;
const EB2_BLOCK_TAG_BROTLI = 1;
const EB2_BROTLI_QUALITY = 5;
const EB2_BROTLI_LGWIN = 22;
const EB2_BLOCK_MAX_JSON_BYTES = 200 * 1024;
const EB2_MAX_DUPLICATE_RECORD_SLOTS = 1024;
const EB2_MAX_PENDING_MARKERS = 4096;

/** One stored/delta EB2 block (canonical `tag|u32be len|payload` + decoded). */
export interface Eb2Block {
  encoded: number[];
  records: FreenetTimelineRecord[];
  jsonBytes: number;
}

function compressEb2Payload(jsonText: string): number[] {
  const compressed = brotliCompressSync(Buffer.from(jsonText, 'utf8'), {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: EB2_BROTLI_QUALITY,
      [zlibConstants.BROTLI_PARAM_LGWIN]: EB2_BROTLI_LGWIN,
    },
  });
  return Array.from(compressed);
}

function isLegacyNullState(bytes: Uint8Array): boolean {
  return bytes.length <= 4 && textDecoder.decode(bytes).trim() === 'null';
}

/**
 * Strict EB2 decoder mirroring the contract's `decode_blocks_with_budget`:
 * accepts ONLY `EB2` + block list of `tag = 1` brotli blocks (tag 0 RAW,
 * plain JSON / EB1 / unknown tags are rejected), bounded to 10 MiB stored and
 * 128 MiB decompressed, schema_version must be 1 when `requireSchemaOne`.
 */
export function decodeEb2BlocksStrict(
  input: readonly number[] | Uint8Array,
  options: { requireSchemaOne?: boolean } = {},
): Eb2Block[] {
  const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input);
  if (bytes.length === 0 || isLegacyNullState(bytes)) return [];
  if (bytes.length > FREENET_TIMELINE_MAX_STATE_BYTES) {
    throw new Error(
      'InvalidState: CHUNK_CAPACITY_EXCEEDED: stored state exceeds MAX_STATE_BYTES (10 MiB)',
    );
  }
  if (
    bytes[0] !== EB2_MAGIC[0] ||
    bytes[1] !== EB2_MAGIC[1] ||
    bytes[2] !== EB2_MAGIC[2]
  ) {
    throw new Error(
      'InvalidDelta: unrecognized state encoding (this contract accepts EB2 brotli blocks only)',
    );
  }
  if (bytes.length < 7) {
    throw new Error('InvalidDelta: EB2 state header is truncated');
  }
  const count =
    ((bytes[3] as number) << 24) |
    ((bytes[4] as number) << 16) |
    ((bytes[5] as number) << 8) |
    (bytes[6] as number);
  if (count > (bytes.length - 7) / 5) {
    throw new Error('InvalidDelta: EB2 block count exceeds payload');
  }
  let offset = 7;
  let remainingBudget = FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES;
  const blocks: Eb2Block[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 5 > bytes.length) {
      throw new Error('InvalidDelta: truncated EB2 block header');
    }
    const tag = bytes[offset] as number;
    const len =
      (((bytes[offset + 1] as number) << 24) |
        ((bytes[offset + 2] as number) << 16) |
        ((bytes[offset + 3] as number) << 8) |
        (bytes[offset + 4] as number)) >>>
      0;
    offset += 5;
    if (len > bytes.length - offset) {
      throw new Error('InvalidDelta: truncated EB2 block payload');
    }
    const payload = bytes.subarray(offset, offset + len);
    offset += len;
    if (tag === EB2_BLOCK_TAG_RAW) {
      throw new Error(
        'InvalidDelta: RAW block tag 0 is not accepted by this contract',
      );
    }
    if (tag !== EB2_BLOCK_TAG_BROTLI) {
      throw new Error(`InvalidDelta: unknown state block tag ${tag}`);
    }
    let decompressed: Buffer;
    try {
      decompressed = brotliDecompressSync(payload, {
        maxOutputLength: Math.max(1, remainingBudget),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/output|too large|maxoutput/i.test(message)) {
        throw new Error(
          'InvalidState: CHUNK_CAPACITY_EXCEEDED: decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)',
        );
      }
      throw new Error(`InvalidDelta: brotli block could not be decoded (${message})`);
    }
    if (decompressed.length > remainingBudget) {
      throw new Error(
        'InvalidState: CHUNK_CAPACITY_EXCEEDED: decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)',
      );
    }
    remainingBudget -= decompressed.length;
    const jsonText = decompressed.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new Error('InvalidDelta: block JSON is unreadable');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('InvalidDelta: block envelope must be an object');
    }
    const raw = parsed as Record<string, unknown>;
    const schema = raw.schema_version;
    if (options.requireSchemaOne === true) {
      if (schema !== 1) {
        throw new Error('InvalidDelta: block schema_version must be 1');
      }
    } else if (
      schema !== undefined &&
      (typeof schema !== 'number' || !Number.isSafeInteger(schema) || schema < 1)
    ) {
      // Absent schema_version defaults to 1 (Rust `#[serde(default)]`); an
      // explicit null/0/negative/fractional value stays fail-closed.
      throw new Error('InvalidDelta: block schema_version is invalid');
    }
    if (!Array.isArray(raw.records)) {
      throw new Error('InvalidDelta: block records array is missing');
    }
    const seen = new Set<string>();
    const records: FreenetTimelineRecord[] = [];
    for (const item of raw.records) {
      const record = parseFreenetTimelineRecord(item);
      if (record === null) {
        throw new Error('InvalidDelta: block contains an invalid record');
      }
      if (seen.has(record.id)) {
        throw new Error('InvalidDelta: duplicate record id inside one block');
      }
      seen.add(record.id);
      records.push(record);
    }
    blocks.push({
      encoded: [tag, ...u32be(len), ...Array.from(payload)],
      records,
      jsonBytes: Buffer.byteLength(jsonText, 'utf8'),
    });
  }
  if (offset !== bytes.length) {
    throw new Error('InvalidDelta: trailing bytes after EB2 blocks');
  }
  return blocks;
}

/** Build canonical EB2 blocks from records (envelopes <= 200 KiB JSON). */
export function buildEb2Blocks(
  records: readonly FreenetTimelineRecord[],
  schemaVersion = 1,
): Eb2Block[] {
  const baseEnvelope = utf8Length(
    JSON.stringify({ schema_version: schemaVersion, records: [] }),
  );
  const groups: FreenetTimelineRecord[][] = [];
  let current: FreenetTimelineRecord[] = [];
  let currentBytes = baseEnvelope;
  for (const record of records) {
    const recordBytes = utf8Length(JSON.stringify(record)) + 1;
    if (
      current.length > 0 &&
      currentBytes + recordBytes > EB2_BLOCK_MAX_JSON_BYTES
    ) {
      groups.push(current);
      current = [];
      currentBytes = baseEnvelope;
    }
    current.push(record);
    currentBytes += recordBytes;
  }
  if (current.length > 0) groups.push(current);
  return groups.map((group) => {
    const jsonText = JSON.stringify({
      schema_version: schemaVersion,
      records: group,
    });
    const payload = compressEb2Payload(jsonText);
    return {
      encoded: [EB2_BLOCK_TAG_BROTLI, ...u32be(payload.length), ...payload],
      records: group.map((record) => record),
      jsonBytes: utf8Length(jsonText),
    };
  });
}

/** Serialize blocks as canonical EB2 bytes (`magic|count|blocks`). */
export function serializeEb2Blocks(blocks: readonly Eb2Block[]): number[] {
  const out: number[] = [...EB2_MAGIC, ...u32be(blocks.length)];
  for (const block of blocks) out.push(...block.encoded);
  return out;
}

/** Native-equivalent delta encoder (`freenet_timeline_delta_encode`). */
export function encodeEb2DeltaBytes(
  records: readonly FreenetTimelineRecord[],
): number[] {
  return serializeEb2Blocks(buildEb2Blocks(records));
}

/**
 * Native-equivalent stored state decoder (`freenet_timeline_state_decode`):
 * strict EB2/tag-1 block decode with forward-compatible `schema_version >= 1`
 * (a missing key reads as 1; explicit null/0/negative/fractional rejected — the
 * current contract still writes/validates schema 1), fold duplicate ids by
 * `freenetRecordWins`, apply delete/purge + newest-first order, and return
 * canonical `schema_version: 1` JSON text.
 */
export function decodeEb2StateToJsonText(
  input: readonly number[] | Uint8Array,
): string | null {
  try {
    const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input);
    if (bytes.length === 0 || isLegacyNullState(bytes)) {
      return JSON.stringify({ schema_version: 1, records: [] });
    }
    // Mirrors the host-side READ decoder (`freenet_timeline_state_decode`): it
    // accepts a forward-compatible `schema_version >= 1` per block and returns
    // canonical `schema_version: 1` JSON, so an older client can still read a
    // chunk written by a newer generation.
    const blocks = decodeEb2BlocksStrict(bytes, { requireSchemaOne: false });
    const records = blocks.flatMap((block) => block.records);
    const merged = mergeTimelineRecords([], records);
    return JSON.stringify({ schema_version: 1, records: merged });
  } catch {
    return null;
  }
}

export interface MemoryKV {
  map: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createMemoryKV(): MemoryKV {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

/* ------------------------------------------------------------------------ */
/* In-memory Freenet contract network simulator                              */
/* ------------------------------------------------------------------------ */

export interface BoardCell {
  kind: 'board';
  chunks: string[];
}

export interface ChunkCell {
  kind: 'chunk';
  /** Canonical EB2 block set (stored verbatim, never recompressed). */
  blocks: Eb2Block[];
  capBytes: number;
  /** When set, GET serves these exact raw state bytes (future-schema probe). */
  rawStateOverride?: number[];
}

export type ContractCell = BoardCell | ChunkCell;

interface ContractMeta {
  contractId: string;
  keyHex: string;
  kind: 'board' | 'chunk';
  generation: string;
  param: string;
}

function foldRecordWinner(
  byId: Map<string, FreenetTimelineRecord>,
  record: FreenetTimelineRecord,
): void {
  const current = byId.get(record.id);
  if (current === undefined || freenetRecordWins(record, current)) {
    byId.set(record.id, record);
  }
}

function sameRecordOrder(
  a: FreenetTimelineRecord,
  b: FreenetTimelineRecord,
): boolean {
  return !freenetRecordWins(a, b) && !freenetRecordWins(b, a);
}

function sameEncodedBytes(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Contract-faithful delete/purge resolution over the folded record set:
 * - returns the winners map, the retained ids (live records + purge-hidden
 *   delete markers, so a block holding only a purged marker stays retained)
 *   and whether a block record is the retained winning record.
 */
function resolveRetention(byId: Map<string, FreenetTimelineRecord>): {
  retainedIds: Set<string>;
} {
  const records = [...byId.values()];
  const dropped = new Set<string>();
  const tombstoned = new Set<string>();
  const purged = new Set<string>();
  for (const record of records) {
    if (record.kind !== 'delete' || record.parent === null) continue;
    const target = byId.get(record.parent);
    if (target === undefined) continue;
    if (!freenetDeleteIsAuthorized(target.author, record.author)) {
      dropped.add(record.id);
    } else if (target.kind !== 'delete') {
      tombstoned.add(target.id);
    }
  }
  for (const record of records) {
    if (record.kind !== 'purge' || record.parent === null) continue;
    if (dropped.has(record.id) || tombstoned.has(record.id)) continue;
    const target = byId.get(record.parent);
    if (target === undefined) continue;
    if (target.kind !== 'delete') {
      dropped.add(record.id);
    } else if (freenetPurgeIsAuthorized(target.author, record.author)) {
      purged.add(target.id);
    } else {
      dropped.add(record.id);
    }
  }
  const retainedIds = new Set<string>();
  for (const record of records) {
    if (!dropped.has(record.id) && !tombstoned.has(record.id)) {
      retainedIds.add(record.id);
    }
  }
  // Reference `purged` so the read view rule is documented here: purged delete
  // markers are hidden from reads yet retained in the block set.
  void purged;
  return { retainedIds };
}

function canonicalBlockOrderKey(encoded: readonly number[]): string {
  return createHash('sha256')
    .update(Uint8Array.from(encoded))
    .digest('hex');
}

export class MockNetwork {
  readonly metaByKeyHex = new Map<string, ContractMeta>();
  readonly metaByContractId = new Map<string, ContractMeta>();
  readonly cells = new Map<string, ContractCell>();
  nowMs: number;
  defaultChunkCapBytes: number = FREENET_TIMELINE_MAX_STATE_BYTES;
  /**
   * Simulated per-request network latency (cold-cache budget scenario):
   * - `latencyModelMs` is the REALISTIC LAN/WAN latency each GET/UPDATE pays
   *   on a real Freenet node; it is accumulated per device as the modeled
   *   delay sum (budget check).
   * - `latencyRealMs` is the wall-clock delay actually slept so the mock runs
   *   in milliseconds while keeping real concurrency/ordering behavior.
   */
  latencyModelMs = 0;
  latencyRealMs = 0;

  constructor(nowMs: number) {
    this.nowMs = nowMs;
  }

  register(
    generation: string,
    kind: 'board' | 'chunk',
    param: string,
  ): ContractMeta {
    const contractId = fakeInstanceId(`${generation}:${kind}:${param}`);
    const existing = this.metaByContractId.get(contractId);
    if (existing !== undefined) return existing;
    const meta: ContractMeta = {
      contractId,
      keyHex: instanceKeyHex(contractId),
      kind,
      generation,
      param,
    };
    this.metaByKeyHex.set(meta.keyHex, meta);
    this.metaByContractId.set(contractId, meta);
    return meta;
  }

  boardId(generation: string, day: string): string {
    return this.register(generation, 'board', day).contractId;
  }

  chunkId(generation: string, label: string): string {
    return this.register(generation, 'chunk', label).contractId;
  }

  ensureBoard(generation: string, day: string): string {
    const id = this.boardId(generation, day);
    if (!this.cells.has(id)) {
      this.cells.set(id, { kind: 'board', chunks: [] });
    }
    return id;
  }

  ensureChunk(generation: string, label: string, capBytes?: number): string {
    const id = this.chunkId(generation, label);
    if (!this.cells.has(id)) {
      this.cells.set(id, {
        kind: 'chunk',
        blocks: [],
        capBytes: capBytes ?? this.defaultChunkCapBytes,
      });
    }
    return id;
  }

  /** CRDT set-union append of chunk labels to a day's Board. */
  appendBoard(
    generation: string,
    day: string,
    labels: readonly string[],
  ): boolean {
    if (!labels.every((label) => isValidChunkLabel(label))) return false;
    const id = this.ensureBoard(generation, day);
    const cell = this.cells.get(id);
    if (cell === undefined || cell.kind !== 'board') return false;
    cell.chunks = sortChunkLabels([...cell.chunks, ...labels]);
    return true;
  }

  seedBoard(generation: string, day: string, chunks: readonly string[]): string {
    const id = this.boardId(generation, day);
    this.cells.set(id, { kind: 'board', chunks: sortChunkLabels(chunks) });
    return id;
  }

  seedChunk(
    generation: string,
    label: string,
    records: readonly FreenetTimelineRecord[],
    options: { capBytes?: number; rawStateOverride?: number[] } = {},
  ): string {
    return this.seedChunkBlocks(
      generation,
      label,
      buildEb2Blocks(records),
      options,
    );
  }

  seedChunkBlocks(
    generation: string,
    label: string,
    blocks: readonly Eb2Block[],
    options: { capBytes?: number; rawStateOverride?: number[] } = {},
  ): string {
    const id = this.chunkId(generation, label);
    const cell: ChunkCell = {
      kind: 'chunk',
      blocks: blocks.map((block) => ({
        encoded: [...block.encoded],
        records: [...block.records],
        jsonBytes: block.jsonBytes,
      })),
      capBytes: options.capBytes ?? this.defaultChunkCapBytes,
    };
    if (options.rawStateOverride !== undefined) {
      cell.rawStateOverride = [...options.rawStateOverride];
    }
    this.cells.set(id, cell);
    return id;
  }

  /** Seed an exact retired contract instance id (arbitrary valid id). */
  seedRetiredChunk(
    contractId: string,
    records: readonly FreenetTimelineRecord[],
  ): string {
    const keyHex = instanceKeyHex(contractId);
    const meta: ContractMeta = {
      contractId,
      keyHex,
      kind: 'chunk',
      generation: 'retired',
      param: contractId,
    };
    this.metaByKeyHex.set(keyHex, meta);
    this.metaByContractId.set(contractId, meta);
    this.cells.set(contractId, {
      kind: 'chunk',
      blocks: buildEb2Blocks(records),
      capBytes: FREENET_TIMELINE_MAX_STATE_BYTES,
    });
    return contractId;
  }

  serializeCell(cell: ContractCell): number[] {
    if (cell.kind === 'board') {
      return encodeJson({ chunks: sortChunkLabels(cell.chunks) });
    }
    if (cell.rawStateOverride !== undefined) return [...cell.rawStateOverride];
    if (cell.blocks.length === 0) return encodeJson(null);
    return serializeEb2Blocks(cell.blocks);
  }

  applyBoardDelta(contractId: string, bytes: readonly number[]): void {
    const meta = this.metaByContractId.get(contractId);
    const cell = this.cells.get(contractId);
    if (meta === undefined || cell === undefined || cell.kind !== 'board') {
      throw new Error('not found');
    }
    // Real parser: rejects duplicate labels, wrong-day labels, invalid labels
    // and malformed envelopes (matching the Board contract's board_is_valid).
    const parsed = parseFreenetBoardStateDetailed(
      Uint8Array.from(bytes),
      meta.param,
    );
    if (parsed.kind !== 'ok') {
      throw new Error(
        `InvalidDelta: board delta rejected (${parsed.kind === 'empty' ? 'empty' : 'invalid'} board state)`,
      );
    }
    const incoming = parsed.state.chunks;
    // Set-union CRDT: concurrent appends from different devices never erase
    // each other, regardless of delivery order or duplicates.
    cell.chunks = sortChunkLabels([...new Set([...cell.chunks, ...incoming])]);
  }

  applyChunkDelta(contractId: string, bytes: readonly number[]): void {
    const cell = this.cells.get(contractId);
    if (cell === undefined || cell.kind !== 'chunk') {
      throw new Error('not found');
    }
    if (cell.rawStateOverride !== undefined) {
      throw new Error('InvalidState: simulated future-schema chunk is read-only');
    }
    // Strict EB2/tag-1/schema-1 delta decode: plain JSON, EB1, RAW (tag 0),
    // unknown tags, truncation and duplicate ids inside one block are rejected.
    let incomingBlocks: Eb2Block[];
    try {
      incomingBlocks = decodeEb2BlocksStrict(bytes, { requireSchemaOne: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('CHUNK_CAPACITY_EXCEEDED')) throw new Error(message);
      throw new Error(message.startsWith('InvalidDelta') ? message : `InvalidDelta: ${message}`);
    }
    if (incomingBlocks.length === 0) return;
    for (const block of incomingBlocks) {
      for (const record of block.records) {
        if (!isRecordValidUnderCurrentRules(record)) {
          throw new Error('InvalidDelta: delta contains an invalid record');
        }
      }
    }
    // Fold current winners; append only blocks contributing a new or winning
    // record (identical replay is a no-op, never a capacity error).
    const currentWinners = new Map<string, FreenetTimelineRecord>();
    for (const block of cell.blocks) {
      for (const record of block.records) foldRecordWinner(currentWinners, record);
    }
    const contributes = (record: FreenetTimelineRecord): boolean => {
      const current = currentWinners.get(record.id);
      return current === undefined || freenetRecordWins(record, current);
    };
    const appended = incomingBlocks.filter((block) =>
      block.records.some((record) => contributes(record)),
    );
    if (appended.length === 0) return;
    const proposed: Eb2Block[] = cell.blocks.map((block) => ({
      encoded: block.encoded,
      records: block.records,
      jsonBytes: block.jsonBytes,
    }));
    for (const block of appended) {
      if (!proposed.some((existing) => sameEncodedBytes(existing.encoded, block.encoded))) {
        proposed.push(block);
      }
    }
    // Canonical block-set merge: fold all records, apply delete/purge, drop
    // blocks with no retained winning record, dedupe + sort canonically.
    const folded = new Map<string, FreenetTimelineRecord>();
    for (const block of proposed) {
      for (const record of block.records) foldRecordWinner(folded, record);
    }
    const { retainedIds } = resolveRetention(folded);
    const canonical: Eb2Block[] = [];
    for (const block of proposed) {
      const hasWinner = block.records.some((record) => {
        if (!retainedIds.has(record.id)) return false;
        const winner = folded.get(record.id);
        if (winner === undefined) return false;
        // Identity fast path: for unique ids the folded winner IS the stored
        // record object, avoiding a heavy record-order-key rebuild per record.
        return winner === record || sameRecordOrder(record, winner);
      });
      if (!hasWinner) continue;
      if (canonical.some((existing) => sameEncodedBytes(existing.encoded, block.encoded))) {
        continue;
      }
      canonical.push(block);
    }
    canonical.sort((a, b) => {
      const ka = canonicalBlockOrderKey(a.encoded);
      const kb = canonicalBlockOrderKey(b.encoded);
      if (ka !== kb) return ka < kb ? -1 : 1;
      const len = Math.min(a.encoded.length, b.encoded.length);
      for (let i = 0; i < len; i += 1) {
        const diff = (a.encoded[i] as number) - (b.encoded[i] as number);
        if (diff !== 0) return diff;
      }
      return a.encoded.length - b.encoded.length;
    });
    // Bloat guards (mirror contract validate_state / validate_delta).
    const totalSlots = canonical.reduce((sum, block) => sum + block.records.length, 0);
    const uniqueIds = folded.size;
    if (totalSlots - uniqueIds > Math.max(uniqueIds, EB2_MAX_DUPLICATE_RECORD_SLOTS)) {
      throw new Error('InvalidDelta: excessive duplicate record slots in state');
    }
    let pendingMarkers = 0;
    for (const record of folded.values()) {
      if (
        (record.kind === 'delete' || record.kind === 'purge') &&
        (record.parent === null || !folded.has(record.parent))
      ) {
        pendingMarkers += 1;
      }
    }
    if (pendingMarkers > EB2_MAX_PENDING_MARKERS) {
      throw new Error('InvalidDelta: too many pending delete/purge markers');
    }
    const decompressedBytes = canonical.reduce((sum, block) => sum + block.jsonBytes, 0);
    if (decompressedBytes > FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES) {
      throw new Error(
        'InvalidState: CHUNK_CAPACITY_EXCEEDED: decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)',
      );
    }
    // Stored (brotli-compressed EB2) state size against the 10 MiB cap
    // (7-byte header + encoded block bytes, no full array copy needed).
    let storedBytes = 7;
    for (const block of canonical) storedBytes += block.encoded.length;
    if (storedBytes > cell.capBytes) {
      throw new Error(
        'InvalidState: CHUNK_CAPACITY_EXCEEDED: max_state_bytes exceeded',
      );
    }
    cell.blocks = canonical;
  }

  boardChunks(generation: string, day: string): string[] | null {
    const cell = this.cells.get(this.boardId(generation, day));
    if (cell === undefined || cell.kind !== 'board') return null;
    return [...cell.chunks];
  }

  chunkRecords(generation: string, label: string): FreenetTimelineRecord[] | null {
    const cell = this.cells.get(this.chunkId(generation, label));
    if (cell === undefined || cell.kind !== 'chunk') return null;
    return cell.blocks.flatMap((block) => block.records);
  }

  chunkBlocks(generation: string, label: string): Eb2Block[] | null {
    const cell = this.cells.get(this.chunkId(generation, label));
    if (cell === undefined || cell.kind !== 'chunk') return null;
    return [...cell.blocks];
  }

  chunkStoredStateBytes(generation: string, label: string): number[] | null {
    const cell = this.cells.get(this.chunkId(generation, label));
    if (cell === undefined || cell.kind !== 'chunk') return null;
    return this.serializeCell(cell);
  }

  /** All raw chunk records of one generation (canonical raw blocks). */
  allGenerationRecords(generation: string): FreenetTimelineRecord[] {
    const all: FreenetTimelineRecord[] = [];
    for (const meta of this.metaByContractId.values()) {
      if (meta.generation !== generation || meta.kind !== 'chunk') continue;
      const cell = this.cells.get(meta.contractId);
      if (cell !== undefined && cell.kind === 'chunk') {
        for (const block of cell.blocks) all.push(...block.records);
      }
    }
    return all;
  }
}

/* ------------------------------------------------------------------------ */
/* Mock device: real FreenetTimelineClient over the mock node                */
/* ------------------------------------------------------------------------ */

export interface DeviceIdentity {
  authorId: string;
  pubkey: string;
}

export interface MockDeviceOptions {
  id: string;
  user: UserId;
  version?: VersionTag;
  signMode?: SigningMode;
  online?: boolean;
  ringReady?: boolean;
  chunkCapBytes?: number;
}

export class MockDevice {
  readonly id: string;
  readonly user: UserId;
  readonly persona: UserPersona;
  readonly network: MockNetwork;
  version: VersionTag;
  signMode: SigningMode;
  display: { name: string; handle: string };
  online: boolean;
  ringReady: boolean;
  chunkCapBytes: number | undefined;
  readonly kv: MemoryKV;
  readonly pendingStore: FreenetPendingStore;
  readonly markerStore: FreenetMigrationStore | null;
  client: FreenetTimelineClient;
  lastView: FreenetTimelineRecord[] = [];
  lastReadKind: 'ok' | 'empty' | 'invalid' | 'error' = 'empty';
  /** Modeled network delay paid by this device's requests (cold-load budget). */
  simulatedDelayMs = 0;
  /** Number of GET/UPDATE requests issued through this device's connection. */
  requestCount = 0;
  /** Peak number of in-flight requests (parallel day pipeline evidence). */
  maxConcurrentRequests = 0;
  /** Requests whose simulated network round-trip has completed so far. */
  completedRequests = 0;
  private inFlightRequests = 0;

  constructor(network: MockNetwork, options: MockDeviceOptions) {
    this.network = network;
    this.id = options.id;
    this.user = options.user;
    this.persona = USERS[options.user];
    this.version = options.version ?? 'v4.2';
    this.signMode = options.signMode ?? 'current';
    this.display = {
      name: this.persona.initialName,
      handle: this.persona.initialHandle,
    };
    this.online = options.online ?? true;
    this.ringReady = options.ringReady ?? true;
    this.chunkCapBytes = options.chunkCapBytes;
    this.kv = createMemoryKV();
    this.pendingStore = createLocalStoragePendingStore(this.kv) as FreenetPendingStore;
    this.markerStore = createLocalStorageMigrationStore(
      this.kv,
      FREENET_LEGACY_MIGRATION_KEY,
    );
    this.client = this.buildClient();
  }

  get identity(): DeviceIdentity {
    return { authorId: this.persona.authorId, pubkey: this.persona.pubkey };
  }

  canWrite(): boolean {
    return this.online && this.ringReady;
  }

  private buildResolver(): TimelineContractResolver {
    const generation = 'current';
    const network = this.network;
    return {
      boardContractId: async (day) => network.boardId(generation, day),
      chunkContractId: async (label) => network.chunkId(generation, label),
      requestBoardPut: async (day) => {
        if (!this.canWrite()) return false;
        network.ensureBoard(generation, day);
        return true;
      },
      requestChunkPut: async (label) => {
        if (!this.canWrite()) return false;
        network.ensureChunk(generation, label, this.chunkCapBytes);
        return true;
      },
      appendBoardChunks: async (day, labels) => {
        if (!this.canWrite()) return false;
        return network.appendBoard(generation, day, labels);
      },
    };
  }

  private buildConnection(): FreenetConnection {
    const network = this.network;
    const assertReachable = (): void => {
      if (!this.online) {
        throw new Error('host error: peer connection is offline');
      }
      if (!this.ringReady) {
        throw new Error('EmptyRing: peer has not joined the network yet');
      }
    };
    const simulateLatency = async (): Promise<void> => {
      this.requestCount += 1;
      this.simulatedDelayMs += network.latencyModelMs;
      this.inFlightRequests += 1;
      if (this.inFlightRequests > this.maxConcurrentRequests) {
        this.maxConcurrentRequests = this.inFlightRequests;
      }
      try {
        if (network.latencyRealMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, network.latencyRealMs));
        }
      } finally {
        this.inFlightRequests -= 1;
        this.completedRequests += 1;
      }
    };
    return {
      async get(req: GetRequest) {
        assertReachable();
        await simulateLatency();
        const key = (req as unknown as { key?: ContractKey }).key;
        const hex = contractKeyHex(key);
        const meta = hex === null ? undefined : network.metaByKeyHex.get(hex);
        if (meta === undefined) throw new Error('not found');
        const cell = network.cells.get(meta.contractId);
        if (cell === undefined) throw new Error('not found');
        return { state: network.serializeCell(cell) } as never;
      },
      async subscribe(_req: SubscribeRequest) {
        assertReachable();
        return undefined as never;
      },
      async update(req: UpdateRequest) {
        assertReachable();
        await simulateLatency();
        const rawReq = req as unknown as {
          key?: ContractKey;
          updateData?: UpdateData;
          data?: UpdateData;
        };
        const hex = contractKeyHex(rawReq.key);
        const meta = hex === null ? undefined : network.metaByKeyHex.get(hex);
        if (meta === undefined) throw new Error('not found');
        const data = rawReq.updateData ?? rawReq.data;
        if (data === undefined) throw new Error('InvalidDelta: missing update data');
        const extracted = extractUpdateBytes(data);
        if (extracted === null) throw new Error('InvalidDelta: missing bytes');
        if (meta.kind === 'board') {
          network.applyBoardDelta(meta.contractId, extracted.bytes);
        } else {
          network.applyChunkDelta(meta.contractId, extracted.bytes);
        }
        return undefined as never;
      },
      async disconnect(_req: DisconnectRequest) {},
    };
  }

  private buildClient(): FreenetTimelineClient {
    return new FreenetTimelineClient({
      createConnection: (_url: string, handler: ResponseHandler) => {
        handler.onOpen();
        return this.buildConnection();
      },
      resolveContracts: this.buildResolver(),
      now: () => this.network.nowMs,
      recentDays: 7,
      pendingStore: this.pendingStore,
      // Native-equivalent Rust IPC bridges: real EB2 brotli delta encoder and
      // strict EB2 stored-state decoder (no plain-JSON fallback in the mock).
      decodeStateBytes: async (bytes) => decodeEb2StateToJsonText(bytes),
      encodeDeltaBytes: async (records) => encodeEb2DeltaBytes(records),
    });
  }

  /** Simulate an app restart / reinstall cycle (fresh in-memory client state). */
  restart(): void {
    this.client.disconnect();
    this.lastView = [];
    this.lastReadKind = 'empty';
    this.client = this.buildClient();
  }

  signRecord(input: SignTimelineRecordInput): FreenetTimelineRecord {
    return signRecordFor(this, applyVersionWriteProfile(this.version, input));
  }

  async pull(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    records: FreenetTimelineRecord[];
  }> {
    const result = await this.client.loadFullStateDetailed();
    this.lastReadKind = result.kind;
    if (result.kind === 'ok' || result.kind === 'empty') {
      this.lastView = result.state.records;
      return { kind: result.kind, records: result.state.records };
    }
    return { kind: result.kind, records: this.lastView };
  }

  async resync(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    records: FreenetTimelineRecord[];
  }> {
    if (!this.online || !this.ringReady) return this.pull();
    await this.client.refresh();
    return this.pull();
  }

  dispose(): void {
    this.client.disconnect();
  }
}

/**
 * Genuinely different write behavior per app version (rollback/upgrade tests):
 * - v4.0 predates `extra`: it NEVER writes `extra` (strips it if offered);
 * - v4.1 only knows its own `client_ver: 4.1` marker (future keys dropped);
 * - v4.2 writes `extra` verbatim (future flags, nested objects).
 * All versions read through the same real parser layer.
 */
export function applyVersionWriteProfile(
  version: VersionTag,
  input: SignTimelineRecordInput,
): SignTimelineRecordInput {
  if (version === 'v4.0') {
    if (input.extra === undefined) return input;
    const rest = { ...input };
    delete rest.extra;
    return rest;
  }
  if (version === 'v4.1') {
    if (input.extra === undefined) return input;
    return { ...input, extra: { client_ver: 4.1 } };
  }
  return input;
}

export function signRecordFor(
  device: Pick<MockDevice, 'signMode' | 'identity'>,
  input: SignTimelineRecordInput,
): FreenetTimelineRecord {
  const author = device.identity.authorId;
  const parent = input.parent ?? null;
  const id =
    device.signMode === 'old-id'
      ? legacyLogicalId(
          input.kind,
          author,
          parent,
          input.created_at,
          input.message,
          input.name,
          input.handle,
        )
      : canonicalLogicalId(
          input.kind,
          author,
          parent,
          input.created_at,
          input.message,
        );
  const record: FreenetTimelineRecord = {
    id,
    kind: input.kind,
    author,
    name: input.name,
    handle: input.handle,
    message: input.message,
    created_at: input.created_at,
    parent,
    reply_to_copy: input.reply_to_copy ?? null,
    ...(input.commentsEnabled !== undefined
      ? { comments_enabled: input.commentsEnabled }
      : {}),
    ...(input.extra !== undefined && input.extra !== null
      ? { extra: input.extra }
      : {}),
    pubkey: device.identity.pubkey,
    sig: '',
  };
  const domain =
    device.signMode === 'old-id' ? SIGN_DOMAIN_LEGACY : SIGN_DOMAIN_CURRENT;
  record.sig = signatureForDomain(domain, record);
  return record;
}

/* ------------------------------------------------------------------------ */
/* Mock profile contracts (real FreenetProfileClient over in-memory network) */
/* ------------------------------------------------------------------------ */

/**
 * In-memory profile contracts + a fake Freenet node connection factory that
 * drives the REAL `FreenetProfileClient` (serialized queue, GET/UPDATE, strict
 * state decode, publish read-back acceptance).
 *
 * Contract-faithful rules:
 * - a never-published profile contract serves the 4-byte state `"null"`;
 * - an absent instance is reported as `not found` (treated as unpublished);
 * - an UPDATE is accepted only when the profile parses via
 *   `parseFreenetProfileState` and strictly increases `version` (monotonicity),
 *   and never moves `updated_at` backwards.
 */
export class MockProfileNetwork {
  readonly cells = new Map<string, number[]>();
  private readonly keyToInstance = new Map<string, string>();
  private readonly instanceByAuthor = new Map<string, string>();

  registerAuthor(authorId: string, initialBytes?: readonly number[]): string {
    const existing = this.instanceByAuthor.get(authorId);
    if (existing !== undefined) return existing;
    const instanceId = fakeInstanceId(`profile:${authorId}`);
    this.instanceByAuthor.set(authorId, instanceId);
    this.keyToInstance.set(instanceKeyHex(instanceId), instanceId);
    const seed = initialBytes ?? Array.from(textEncoder.encode('null'));
    this.cells.set(instanceId, [...seed]);
    return instanceId;
  }

  instanceFor(authorId: string): string {
    return this.registerAuthor(authorId);
  }

  rawBytes(instanceId: string): number[] {
    return [...(this.cells.get(instanceId) ?? [])];
  }

  private resolveKey(key: unknown): string | null {
    const hex = contractKeyHex(key);
    if (hex === null) return null;
    return this.keyToInstance.get(hex) ?? null;
  }

  applyUpdate(instanceId: string, bytes: readonly number[]): void {
    const incoming = parseFreenetProfileState(bytes);
    if (incoming === null) {
      throw new Error('InvalidDelta: invalid profile state');
    }
    const current = parseFreenetProfileState(this.cells.get(instanceId));
    if (current !== null) {
      if (incoming.version <= current.version) {
        throw new Error('InvalidDelta: profile version must strictly increase');
      }
      if (incoming.updated_at < current.updated_at) {
        throw new Error('InvalidDelta: profile updated_at cannot move backwards');
      }
    }
    this.cells.set(instanceId, [...bytes]);
  }

  createClient(): FreenetProfileClient {
    return new FreenetProfileClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: (_url, handler) => {
        handler.onOpen();
        return {
          get: async (req: GetRequest) => {
            const instanceId = this.resolveKey(
              (req as unknown as { key?: unknown }).key,
            );
            if (instanceId === null) throw new Error('Contract not found');
            const bytes = this.cells.get(instanceId);
            if (bytes === undefined) throw new Error('Contract not found');
            return { state: [...bytes] } as never;
          },
          update: async (req: UpdateRequest) => {
            const raw = req as unknown as {
              key?: unknown;
              updateData?: UpdateData;
              data?: UpdateData;
            };
            const instanceId = this.resolveKey(raw.key);
            if (instanceId === null) throw new Error('Contract not found');
            const data = raw.updateData ?? raw.data;
            const extracted = data === undefined ? null : extractUpdateBytes(data);
            if (extracted === null) {
              throw new Error('InvalidDelta: missing update bytes');
            }
            this.applyUpdate(instanceId, extracted.bytes);
            return { summary: [] } as never;
          },
          disconnect: async () => undefined,
        } as never;
      },
    });
  }

  async readProfile(
    client: FreenetProfileClient,
    authorId: string,
  ): Promise<FreenetProfile | null> {
    const instanceId = this.registerAuthor(authorId);
    return client.getProfile(instanceId, authorId);
  }

  async publishProfile(
    client: FreenetProfileClient,
    authorId: string,
    profile: FreenetProfile,
  ): Promise<boolean> {
    const instanceId = this.registerAuthor(authorId);
    return client.publishProfile(instanceId, profile, authorId);
  }
}

/** Build a contract-valid wire profile with a canonical base64 avatar. */
export function makeMockProfile(
  user: UserId,
  version: number,
  name: string,
  handle: string,
  updatedAt: number,
): FreenetProfile {
  const persona = USERS[user];
  const avatar = Buffer.from(`avatar-${user}-v${version}`, 'utf8').toString(
    'base64',
  );
  return {
    version,
    handle,
    display_name: name,
    bio: `${name} bio v${version}`,
    avatar,
    avatar_mime: 'image/webp',
    updated_at: updatedAt,
    history: [],
    pubkey: persona.pubkey,
    sig: 'bb'.repeat(70),
  };
}

/** Latest expected profile for one author, compared across every device. */
export interface ExpectedProfileTarget {
  version: number;
  display: ProfileDisplay;
  avatar: string;
}

/** Shared per-device profile client cache used by the verification pass. */
export interface ProfileVerificationContext {
  network: MockProfileNetwork;
  clients: Map<string, FreenetProfileClient>;
  caches: Map<string, Map<string, CachedFreenetProfile>>;
}

function ensureProfileClient(
  context: ProfileVerificationContext,
  deviceId: string,
): FreenetProfileClient {
  let client = context.clients.get(deviceId);
  if (client === undefined) {
    client = context.network.createClient();
    context.clients.set(deviceId, client);
  }
  if (!context.caches.has(deviceId)) {
    context.caches.set(deviceId, new Map());
  }
  return client;
}

/** Broad placeholder matcher (`Kitsune-XXXX`, `@kitsune_xxxx`, `kitsune-ljsv`). */
export const PLACEHOLDER_LEAK_PATTERN = /kitsune[-_][a-z0-9]{4,}/i;

export function containsPlaceholderLeak(text: string): boolean {
  return PLACEHOLDER_LEAK_PATTERN.test(text);
}

/**
 * Drive the REAL profile read/display path on every device and assert:
 * - the fetched profile (via `FreenetProfileClient` + `resolveFeedProfiles`) is
 *   the latest version/name/UID/avatar;
 * - every post card and comment shows the latest profile name/UID via the real
 *   `postDisplay(post, profiles)` (2-arg, own profile inside the map);
 * - no placeholder (`Kitsune-XXXX` / `@kitsune_xxxx`) leaks in any display or
 *   raw visible record.
 */
export async function verifyProfileDisplays(
  world: InvariantWorld,
  context: ProfileVerificationContext,
  expectedByAuthor: ReadonlyMap<string, ExpectedProfileTarget>,
  options: {
    deviceIds?: readonly string[];
    stage: string;
    /** Skip the raw wire-record placeholder check (pre-repair state only). */
    allowRawPlaceholderRecords?: boolean;
  },
): Promise<Violation[]> {
  const violations: Violation[] = [];
  const authorIds = [...expectedByAuthor.keys()];
  const deviceIds = options.deviceIds ?? world.deviceIds();
  const add = (
    invariant: string,
    device: string,
    detail: string,
  ): void => {
    violations.push({
      invariant: `${invariant}@${options.stage}`,
      device,
      detail,
    });
  };
  for (const deviceId of deviceIds) {
    const device = world.device(deviceId);
    if (!device.online || !device.ringReady) continue;
    const client = ensureProfileClient(context, deviceId);
    const cache = context.caches.get(deviceId) ?? new Map<string, CachedFreenetProfile>();
    const fetched = new Map<string, FreenetProfile | null>();
    const effective = await resolveFeedProfiles(authorIds, {
      readCache: async (ids) => {
        const rows: CachedFreenetProfile[] = [];
        for (const id of ids) {
          const row = cache.get(id);
          if (row !== undefined) rows.push(row);
        }
        return rows;
      },
      contractIdFor: async (authorId) => context.network.instanceFor(authorId),
      getProfile: async (instanceId, authorId) => {
        const profile = await client.getProfile(instanceId, authorId);
        if (authorId !== undefined) fetched.set(authorId, profile);
        return profile;
      },
      storeProfile: (row) => {
        cache.set(row.authorId, row);
      },
      now: () => world.now(),
      // ttlMs -1 forces a fresh contract GET on every verification pass even
      // when the clock has not advanced since the cached row was stored.
      ttlMs: -1,
    });
    context.caches.set(deviceId, cache);

    for (const authorId of authorIds) {
      const expected = expectedByAuthor.get(authorId);
      if (expected === undefined) continue;
      const profile = fetched.get(authorId) ?? null;
      if (profile === null) {
        add('profile-fetch-null', deviceId, `author ${authorId.slice(0, 8)} profile unreadable`);
      } else {
        const display = profileDisplayFrom(profile);
        if (profile.version !== expected.version) {
          add(
            'profile-version-stale',
            deviceId,
            `author ${authorId.slice(0, 8)} version ${profile.version} != latest ${expected.version}`,
          );
        }
        if (
          display.name !== expected.display.name ||
          display.handle !== expected.display.handle
        ) {
          add(
            'profile-display-stale',
            deviceId,
            `author ${authorId.slice(0, 8)} profile screen shows "${display.name}" ${display.handle}, expected "${expected.display.name}" ${expected.display.handle}`,
          );
        }
        if (profile.avatar !== expected.avatar) {
          add(
            'profile-avatar-stale',
            deviceId,
            `author ${authorId.slice(0, 8)} avatar version mismatch`,
          );
        }
        if (
          containsPlaceholderLeak(display.name) ||
          containsPlaceholderLeak(display.handle)
        ) {
          add(
            'placeholder-in-profile-screen',
            deviceId,
            `author ${authorId.slice(0, 8)} profile screen leaks placeholder (${display.name} ${display.handle})`,
          );
        }
      }
      const effectiveDisplay = effective.get(authorId);
      if (effectiveDisplay === undefined) {
        add('effective-profile-missing', deviceId, `author ${authorId.slice(0, 8)} missing from effectiveProfiles`);
      } else {
        const normalized = normalizeProfileDisplay(
          effectiveDisplay.name,
          effectiveDisplay.handle,
        );
        if (
          normalized.name !== expected.display.name ||
          normalized.handle !== expected.display.handle
        ) {
          add(
            'effective-profile-stale',
            deviceId,
            `author ${authorId.slice(0, 8)} effectiveProfiles shows "${normalized.name}" ${normalized.handle}, expected "${expected.display.name}" ${expected.display.handle}`,
          );
        }
      }
    }

    const visible = device.lastView;
    const remotePosts = visible
      .filter((record) => record.kind === 'post')
      .map(freenetRecordToTimelinePost);
    const feed = mergeFeedPosts([], remotePosts, {
      selfAuthorId: device.identity.authorId,
    });
    const feedKeys = feed.map((post) =>
      entryKeyOf('post', post.authorId ?? '', post.createdAt, post.message),
    );
    if (new Set(feedKeys).size !== feedKeys.length) {
      add('feed-duplicate', deviceId, 'mergeFeedPosts produced a duplicate post');
    }
    for (const post of feed) {
      const shown = postDisplay(post, effective);
      const expected =
        post.authorId !== undefined ? expectedByAuthor.get(post.authorId) : undefined;
      if (
        expected !== undefined &&
        (shown.name !== expected.display.name ||
          shown.handle !== expected.display.handle)
      ) {
        add(
          'post-card-stale',
          deviceId,
          `post "${post.message.slice(0, 24)}" card shows "${shown.name}" ${shown.handle}, expected "${expected.display.name}" ${expected.display.handle}`,
        );
      }
      if (containsPlaceholderLeak(shown.name) || containsPlaceholderLeak(shown.handle)) {
        add(
          'placeholder-in-post-card',
          deviceId,
          `post "${post.message.slice(0, 24)}" card leaks placeholder (${shown.name} ${shown.handle})`,
        );
      }
    }
    const commentsByParent = repliesByParent(visible);
    for (const [postId, comments] of commentsByParent) {
      const merged = mergeThreadComments([], comments, {
        postId,
        selfAuthorId: device.identity.authorId,
      });
      for (const comment of merged) {
        const shown = postDisplay(
          {
            authorId: comment.authorId ?? null,
            authorName: comment.author.name,
            authorHandle: comment.author.handle,
          },
          effective,
        );
        const expected =
          comment.authorId !== undefined
            ? expectedByAuthor.get(comment.authorId)
            : undefined;
        if (
          expected !== undefined &&
          (shown.name !== expected.display.name ||
            shown.handle !== expected.display.handle)
        ) {
          add(
            'comment-display-stale',
            deviceId,
            `comment "${comment.text.slice(0, 24)}" shows "${shown.name}" ${shown.handle}, expected "${expected.display.name}" ${expected.display.handle}`,
          );
        }
        if (
          containsPlaceholderLeak(shown.name) ||
          containsPlaceholderLeak(shown.handle)
        ) {
          add(
            'placeholder-in-comment',
            deviceId,
            `comment "${comment.text.slice(0, 24)}" leaks placeholder (${shown.name} ${shown.handle})`,
          );
        }
      }
    }
    if (options.allowRawPlaceholderRecords === true) continue;
    for (const record of visible) {
      if (record.kind !== 'post' && record.kind !== 'reply') continue;
      if (
        containsPlaceholderLeak(record.name) ||
        containsPlaceholderLeak(record.handle)
      ) {
        add(
          'placeholder-in-visible-record',
          deviceId,
          `${record.kind} "${record.message.slice(0, 24)}" raw record leaks placeholder (${record.name} ${record.handle})`,
        );
      }
    }
  }
  return violations;
}

/* ------------------------------------------------------------------------ */
/* Expected ledger + content keys                                            */
/* ------------------------------------------------------------------------ */

export function entryKeyOf(
  kind: string,
  author: string,
  created_at: number,
  message: string,
): string {
  return `${kind}\u0000${author}\u0000${created_at}\u0000${message}`;
}

export function fullContentKey(record: FreenetTimelineRecord): string {
  return `${record.kind}\u0000${record.author}\u0000${record.created_at}\u0000${
    record.parent ?? ''
  }\u0000${record.message}`;
}

export interface ExpectedEntry {
  label: string;
  kind: 'post' | 'reply';
  authorId: string;
  created_at: number;
  message: string;
  parentKey: string | null;
  extra?: Record<string, unknown>;
  commentsEnabled?: boolean;
}

export class ExpectedLedger {
  readonly entries = new Map<string, ExpectedEntry>();
  readonly recordsByEntryKey = new Map<string, FreenetTimelineRecord>();
  readonly deleted = new Set<string>();
  readonly likes = new Map<string, Set<string>>();

  registerPost(
    label: string,
    record: FreenetTimelineRecord,
    extra?: Record<string, unknown>,
    commentsEnabled?: boolean,
  ): string {
    const key = entryKeyOf('post', record.author, record.created_at, record.message);
    const entry: ExpectedEntry = {
      label,
      kind: 'post',
      authorId: record.author,
      created_at: record.created_at,
      message: record.message,
      parentKey: null,
    };
    if (extra !== undefined) entry.extra = extra;
    if (commentsEnabled !== undefined) entry.commentsEnabled = commentsEnabled;
    this.entries.set(key, entry);
    this.recordsByEntryKey.set(key, record);
    return key;
  }

  registerReply(
    label: string,
    parentKey: string,
    record: FreenetTimelineRecord,
    extra?: Record<string, unknown>,
  ): string {
    const key = entryKeyOf('reply', record.author, record.created_at, record.message);
    const entry: ExpectedEntry = {
      label,
      kind: 'reply',
      authorId: record.author,
      created_at: record.created_at,
      message: record.message,
      parentKey,
    };
    if (extra !== undefined) entry.extra = extra;
    this.entries.set(key, entry);
    this.recordsByEntryKey.set(key, record);
    return key;
  }

  updateRecord(record: FreenetTimelineRecord): void {
    if (record.kind !== 'post' && record.kind !== 'reply') return;
    const key = entryKeyOf(record.kind, record.author, record.created_at, record.message);
    if (this.entries.has(key)) this.recordsByEntryKey.set(key, record);
  }

  markDeleted(targetKey: string): void {
    this.deleted.add(targetKey);
  }

  registerLike(targetKey: string, authorId: string): void {
    const current = this.likes.get(targetKey) ?? new Set<string>();
    current.add(authorId);
    this.likes.set(targetKey, current);
  }

  activeEntries(): Array<[string, ExpectedEntry]> {
    const out: Array<[string, ExpectedEntry]> = [];
    for (const [key, entry] of this.entries) {
      if (!this.deleted.has(key)) out.push([key, entry]);
    }
    return out;
  }
}

/* ------------------------------------------------------------------------ */
/* World: devices + clock + ledger + operation log                           */
/* ------------------------------------------------------------------------ */

export class InvariantWorld {
  readonly network: MockNetwork;
  readonly devices = new Map<string, MockDevice>();
  readonly ledger = new ExpectedLedger();
  readonly opLog: string[] = [];

  /** Bounded operation log (long runs must not grow unbounded). */
  logOp(entry: string): void {
    this.opLog.push(entry);
    if (this.opLog.length > 400) {
      this.opLog.splice(0, this.opLog.length - 400);
    }
  }

  private readonly previousLocalStorage: unknown;
  private localStorageHidden = false;

  constructor(nowMs: number, defaultChunkCapBytes?: number) {
    this.network = new MockNetwork(nowMs);
    if (defaultChunkCapBytes !== undefined) {
      this.network.defaultChunkCapBytes = defaultChunkCapBytes;
    }
    // Bun's test runner injects a process-global `localStorage`, which would
    // leak the timeline outbox fallback rows across simulated DEVICES and
    // WORLDS (a real device has isolated storage). Hide it for the lifetime of
    // this world so each device's per-device pendingStore + in-memory mirror
    // are the only queue, matching the CLI (non-Tauri) runtime.
    const g = globalThis as { localStorage?: unknown };
    this.previousLocalStorage = g.localStorage;
    try {
      delete g.localStorage;
      this.localStorageHidden = true;
    } catch {
      this.localStorageHidden = false;
    }
  }

  now(): number {
    return this.network.nowMs;
  }

  setNow(ms: number): void {
    this.network.nowMs = ms;
  }

  addDevice(options: MockDeviceOptions): MockDevice {
    const device = new MockDevice(this.network, options);
    this.devices.set(options.id, device);
    return device;
  }

  device(id: string): MockDevice {
    const device = this.devices.get(id);
    if (device === undefined) throw new Error(`unknown device: ${id}`);
    return device;
  }

  deviceIds(): string[] {
    return [...this.devices.keys()];
  }

  setDisplayForUser(user: UserId, display: { name: string; handle: string }): void {
    for (const device of this.devices.values()) {
      if (device.user === user) {
        device.display = { ...display };
      }
    }
  }

  dispose(): void {
    for (const device of this.devices.values()) device.dispose();
    if (this.localStorageHidden) {
      (globalThis as { localStorage?: unknown }).localStorage =
        this.previousLocalStorage;
      this.localStorageHidden = false;
    }
  }
}

export function addStandardDevices(
  world: InvariantWorld,
  overrides: Record<string, Partial<MockDeviceOptions>> = {},
): void {
  for (const spec of STANDARD_DEVICES) {
    const override = overrides[spec.id] ?? {};
    world.addDevice({
      id: spec.id,
      user: spec.user,
      version: spec.version,
      ...override,
    });
  }
}

export async function connectDevice(
  world: InvariantWorld,
  deviceId: string,
): Promise<MockDevice> {
  const device = world.device(deviceId);
  await device.client.connect();
  return device;
}

export async function connectAll(world: InvariantWorld): Promise<void> {
  for (const id of world.deviceIds()) {
    await connectDevice(world, id);
  }
}

export async function resyncDevices(
  world: InvariantWorld,
  deviceIds?: readonly string[],
): Promise<void> {
  const ids = deviceIds ?? world.deviceIds();
  for (const id of ids) {
    const device = world.device(id);
    if (device.online && device.ringReady) {
      await device.resync();
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Publishing helpers (drive the REAL publish helpers / client)              */
/* ------------------------------------------------------------------------ */

function currentDay(world: InvariantWorld): string {
  return utcDayLabel(world.now());
}

export async function publishPostAs(
  world: InvariantWorld,
  deviceId: string,
  message: string,
  options: {
    createdAt?: number;
    extra?: Record<string, unknown>;
    commentsEnabled?: boolean;
    label?: string;
  } = {},
): Promise<FreenetTimelineRecord> {
  const device = world.device(deviceId);
  const createdAt = options.createdAt ?? world.now();
  const result = await publishTimelinePost(
    {
      message,
      name: device.display.name,
      handle: device.display.handle,
      createdAt,
      ...(options.commentsEnabled !== undefined
        ? { commentsEnabled: options.commentsEnabled }
        : {}),
      ...(options.extra !== undefined ? { extra: options.extra } : {}),
    },
    {
      client: device.client,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: device.identity.authorId,
      }),
      signRecord: async (input) => device.signRecord(input),
      queueRecord: (entry) =>
        enqueuePendingFreenetRecord(entry.record, entry.day, device.pendingStore),
    },
  );
  if (
    result.record === null ||
    (result.published !== true && result.queued !== true)
  ) {
    throw new Error(
      `post failed on ${deviceId}: ${result.reason ?? 'unknown'}`,
    );
  }
  world.ledger.registerPost(
    options.label ?? `post:${deviceId}:${createdAt}`,
    result.record,
    options.extra,
    options.commentsEnabled,
  );
  world.logOp(`post ${deviceId} "${message.slice(0, 32)}"`);
  return result.record;
}

export async function publishReplyAs(
  world: InvariantWorld,
  deviceId: string,
  parentRecord: FreenetTimelineRecord,
  message: string,
  options: {
    createdAt?: number;
    extra?: Record<string, unknown>;
    label?: string;
  } = {},
): Promise<FreenetTimelineRecord> {
  const device = world.device(deviceId);
  const createdAt = options.createdAt ?? world.now();
  const parentCopy: FreenetReplyToCopy = {
    id: parentRecord.id,
    author: parentRecord.author,
    name: parentRecord.name,
    handle: parentRecord.handle,
    message: parentRecord.message,
    created_at: parentRecord.created_at,
  };
  let record: FreenetTimelineRecord | null = null;
  if (options.extra !== undefined) {
    record = device.signRecord({
      kind: 'reply',
      created_at: createdAt,
      name: device.display.name,
      handle: device.display.handle,
      message,
      parent: parentRecord.id,
      reply_to_copy: parentCopy,
      extra: options.extra,
    });
    const outcome = await device.client.publishRecord(
      record,
      utcDayLabel(parentRecord.created_at),
    );
    const delivered =
      typeof outcome === 'boolean'
        ? outcome
        : outcome.published === true || outcome.queued === true;
    if (!delivered) {
      throw new Error(
        `reply failed on ${deviceId}: ${
          typeof outcome === 'boolean'
            ? 'publish-failed'
            : (outcome.reason ?? 'publish-failed')
        }`,
      );
    }
  } else {
    const result = await publishTimelineReply(
      {
        parentCanonicalId: parentRecord.id,
        replyToCopy: parentCopy,
        message,
        name: device.display.name,
        handle: device.display.handle,
        createdAt,
      },
      {
        client: device.client,
        fetchStatus: async () => ({
          unlocked: true,
          authorId: device.identity.authorId,
        }),
        signRecord: async (input) => device.signRecord(input),
        queueRecord: (entry) =>
          enqueuePendingFreenetRecord(entry.record, entry.day, device.pendingStore),
      },
    );
    record = result.signed;
    if (
      record === null ||
      (result.published !== true && result.queued !== true)
    ) {
      throw new Error(
        `reply failed on ${deviceId}: ${result.reason ?? 'unknown'}`,
      );
    }
  }
  const parentKey =
    parentRecord.kind === 'post' || parentRecord.kind === 'reply'
      ? entryKeyOf(
          parentRecord.kind,
          parentRecord.author,
          parentRecord.created_at,
          parentRecord.message,
        )
      : '';
  world.ledger.registerReply(
    options.label ?? `reply:${deviceId}:${createdAt}`,
    parentKey,
    record,
    options.extra,
  );
  world.logOp(`reply ${deviceId} "${message.slice(0, 32)}"`);
  return record;
}

export async function publishLikeAs(
  world: InvariantWorld,
  deviceId: string,
  target: FreenetTimelineRecord,
  createdAt?: number,
): Promise<FreenetTimelineRecord> {
  const device = world.device(deviceId);
  const result = await publishTimelineLike(
    {
      targetId: target.id,
      targetCreatedAt: target.created_at,
      name: device.display.name,
      handle: device.display.handle,
      createdAt: createdAt ?? world.now(),
    },
    {
      client: device.client,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: device.identity.authorId,
      }),
      signRecord: async (input) => device.signRecord(input),
      queueRecord: (entry) =>
        enqueuePendingFreenetRecord(entry.record, entry.day, device.pendingStore),
    },
  );
  if (
    result.record === null ||
    (result.published !== true && result.queued !== true)
  ) {
    throw new Error(`like failed on ${deviceId}: ${result.reason ?? 'unknown'}`);
  }
  const targetKey = entryKeyOf(
    target.kind,
    target.author,
    target.created_at,
    target.message,
  );
  world.ledger.registerLike(targetKey, device.identity.authorId);
  world.logOp(`like ${deviceId}`);
  return result.record;
}

export async function publishDeleteAs(
  world: InvariantWorld,
  deviceId: string,
  target: FreenetTimelineRecord,
  options: { forceLastChunk?: boolean; createdAt?: number } = {},
): Promise<FreenetTimelineRecord> {
  const device = world.device(deviceId);
  const authorized = freenetDeleteIsAuthorized(
    target.author,
    device.identity.authorId,
  );
  if (options.forceLastChunk === true) {
    // Bypass the client's parent-chunk map (fresh device that has not read):
    // the delete marker lands in the LAST chunk of the target day, a DIFFERENT
    // chunk than the target record.
    const signed = device.signRecord({
      kind: 'delete',
      created_at: options.createdAt ?? world.now(),
      name: device.display.name,
      handle: device.display.handle,
      message: 'delete',
      parent: target.id,
      reply_to_copy: null,
    });
    const outcome = await device.client.publishRecord(
      signed,
      utcDayLabel(target.created_at),
    );
    const delivered =
      typeof outcome === 'boolean'
        ? outcome
        : outcome.published === true || outcome.queued === true;
    if (!delivered) {
      throw new Error(
        `delete failed on ${deviceId}: ${
          typeof outcome === 'boolean'
            ? 'publish-failed'
            : (outcome.reason ?? 'publish-failed')
        }`,
      );
    }
    if (authorized) {
      world.ledger.markDeleted(
        entryKeyOf(target.kind, target.author, target.created_at, target.message),
      );
    }
    world.logOp(`delete ${deviceId} forceLastChunk`);
    return signed;
  }
  const result = await publishTimelineDelete(
    {
      targetId: target.id,
      targetCreatedAt: target.created_at,
      name: device.display.name,
      handle: device.display.handle,
      createdAt: options.createdAt ?? world.now(),
    },
    {
      client: device.client,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: device.identity.authorId,
      }),
      signRecord: async (input) => device.signRecord(input),
      queueRecord: (entry) =>
        enqueuePendingFreenetRecord(entry.record, entry.day, device.pendingStore),
    },
  );
  if (
    result.record === null ||
    (result.published !== true && result.queued !== true)
  ) {
    throw new Error(`delete failed on ${deviceId}: ${result.reason ?? 'unknown'}`);
  }
  if (authorized) {
    world.ledger.markDeleted(
      entryKeyOf(target.kind, target.author, target.created_at, target.message),
    );
  }
  world.logOp(`delete ${deviceId}`);
  return result.record;
}

export async function publishPurgeAs(
  world: InvariantWorld,
  deviceId: string,
  deleteMarker: FreenetTimelineRecord,
): Promise<FreenetTimelineRecord | null> {
  const device = world.device(deviceId);
  const result = await publishTimelinePurge(
    {
      deleteRecordId: deleteMarker.id,
      day: utcDayLabel(deleteMarker.created_at),
      name: device.display.name,
      handle: device.display.handle,
      createdAt: world.now(),
    },
    {
      client: device.client,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: device.identity.authorId,
      }),
      signRecord: async (input) => device.signRecord(input),
      queueRecord: (entry) =>
        enqueuePendingFreenetRecord(entry.record, entry.day, device.pendingStore),
    },
  );
  if (
    result.record === null ||
    (result.published !== true && result.queued !== true)
  ) {
    throw new Error(
      `purge failed on ${deviceId}: ${result.reason ?? 'unknown'}`,
    );
  }
  world.logOp(`purge ${deviceId}`);
  return result.record;
}

/** Re-sign one record with a new display name/handle (same logical id). */
export async function reSignRecordWithDisplay(
  world: InvariantWorld,
  deviceId: string,
  record: FreenetTimelineRecord,
  display: { name: string; handle: string },
): Promise<FreenetTimelineRecord | null> {
  const device = world.device(deviceId);
  if (!device.canWrite()) return null;
  const signed = device.signRecord({
    kind: record.kind,
    created_at: record.created_at,
    name: display.name,
    handle: display.handle,
    message: record.message,
    parent: record.parent,
    reply_to_copy: record.reply_to_copy,
    ...(record.comments_enabled !== undefined
      ? { commentsEnabled: record.comments_enabled }
      : {}),
    ...(record.extra !== undefined ? { extra: record.extra } : {}),
  });
  // Same-day timeline scenario: target day is the record's created_at UTC day.
  const day = utcDayLabel(record.created_at);
  const outcome = await device.client.publishRecord(signed, day);
  const published =
    typeof outcome === 'boolean' ? outcome : outcome.published || outcome.queued === true;
  if (!published) return null;
  world.ledger.updateRecord(signed);
  return signed;
}

/** Re-sign every own visible entry with the device's current display. */
export async function reSignAllOwnedBy(
  world: InvariantWorld,
  user: UserId,
): Promise<number> {
  const persona = USERS[user];
  const versionRank: Record<VersionTag, number> = {
    'v4.0': 0,
    'v4.1': 1,
    'v4.2': 2,
  };
  const device = [...world.devices.values()]
    .filter((d) => d.user === user && d.canWrite())
    .sort((a, b) => versionRank[b.version] - versionRank[a.version])[0];
  if (device === undefined) return 0;
  let count = 0;
  for (const [key, entry] of world.ledger.activeEntries()) {
    if (entry.authorId !== persona.authorId) continue;
    const record = world.ledger.recordsByEntryKey.get(key);
    if (record === undefined) continue;
    const signed = await reSignRecordWithDisplay(
      world,
      device.id,
      record,
      device.display,
    );
    if (signed !== null) count += 1;
  }
  return count;
}

/* ------------------------------------------------------------------------ */
/* Invariant scanner                                                         */
/* ------------------------------------------------------------------------ */

export interface DeviceSnapshot {
  deviceId: string;
  readKind: string;
  visible: FreenetTimelineRecord[];
  entries: Map<string, FreenetTimelineRecord[]>;
  likesByTargetKey: Map<string, { count: number; authors: string[] }>;
  signature: string;
}

export interface ScanResult {
  ok: boolean;
  violations: Violation[];
  snapshots: DeviceSnapshot[];
}

function buildSnapshot(
  device: MockDevice,
  ledger: ExpectedLedger,
  options: { checkExtra?: boolean },
  violations: Violation[],
): DeviceSnapshot {
  const visible = device.lastView;
  const entries = new Map<string, FreenetTimelineRecord[]>();
  const fullKeys = new Map<string, FreenetTimelineRecord[]>();
  const byId = new Map<string, FreenetTimelineRecord>();
  const idCounts = new Map<string, number>();

  for (const record of visible) {
    idCounts.set(record.id, (idCounts.get(record.id) ?? 0) + 1);
    byId.set(record.id, record);
  }
  for (const [id, count] of idCounts) {
    if (count > 1) {
      violations.push({
        invariant: 'duplicate-id',
        device: device.id,
        detail: `record id ${id} appears ${count} times`,
      });
    }
  }

  for (const record of visible) {
    if (record.kind !== 'post' && record.kind !== 'reply') continue;
    const key = entryKeyOf(record.kind, record.author, record.created_at, record.message);
    const list = entries.get(key);
    if (list === undefined) entries.set(key, [record]);
    else list.push(record);
    const fkey = fullContentKey(record);
    const flist = fullKeys.get(fkey);
    if (flist === undefined) fullKeys.set(fkey, [record]);
    else flist.push(record);
  }
  for (const [key, list] of entries) {
    if (list.length > 1) {
      violations.push({
        invariant: 'duplicate-entry',
        device: device.id,
        detail: `logical entry ${key.replace(/\u0000/g, '|')} appears ${list.length} times (ids: ${list
          .map((r) => r.id.slice(0, 8))
          .join(',')})`,
      });
    }
  }
  for (const [fkey, list] of fullKeys) {
    if (list.length > 1) {
      violations.push({
        invariant: 'duplicate-content',
        device: device.id,
        detail: `same (author,created_at,parent,message) appears ${list.length} times: ${fkey.replace(
          /\u0000/g,
          '|',
        )}`,
      });
    }
  }

  /* reverse check: every visible post/reply/like must exist in the ledger
     (a phantom record appearing on ALL devices at once is still RED). */
  for (const record of visible) {
    if (record.kind === 'post' || record.kind === 'reply') {
      const key = entryKeyOf(
        record.kind,
        record.author,
        record.created_at,
        record.message,
      );
      if (!ledger.entries.has(key)) {
        violations.push({
          invariant: 'phantom-record',
          device: device.id,
          detail: `visible ${record.kind} "${record.message.slice(0, 40)}" by ${record.author.slice(0, 8)} (id ${record.id.slice(0, 8)}) is not in the expected ledger`,
        });
      }
    } else if (record.kind === 'like') {
      const target =
        record.parent !== null ? byId.get(record.parent) : undefined;
      if (
        target !== undefined &&
        (target.kind === 'post' || target.kind === 'reply')
      ) {
        const targetKey = entryKeyOf(
          target.kind,
          target.author,
          target.created_at,
          target.message,
        );
        const expectedAuthors = ledger.likes.get(targetKey);
        if (expectedAuthors === undefined || !expectedAuthors.has(record.author)) {
          violations.push({
            invariant: 'phantom-like',
            device: device.id,
            detail: `visible like by ${record.author.slice(0, 8)} on ${targetKey.replace(/\u0000/g, '|')} is not in the expected ledger`,
          });
        }
      }
    }
  }

  /* expected visible records: no loss, parent links, extra preserved */
  for (const [key, entry] of ledger.entries) {
    const matches = entries.get(key) ?? [];
    if (ledger.deleted.has(key)) {
      if (matches.length > 0) {
        violations.push({
          invariant: 'deleted-resurrected',
          device: device.id,
          detail: `deleted entry ${entry.label} (${entry.kind}) is visible again: ${key.replace(
            /\u0000/g,
            '|',
          )}`,
        });
      }
      continue;
    }
    if (matches.length === 0) {
      violations.push({
        invariant: 'missing-record',
        device: device.id,
        detail: `${entry.kind} "${entry.label}" by ${entry.authorId.slice(0, 8)} is missing`,
      });
      continue;
    }
    const record = matches[0] as FreenetTimelineRecord;
    if (record.kind !== entry.kind) {
      violations.push({
        invariant: 'kind-mismatch',
        device: device.id,
        detail: `${entry.label}: expected ${entry.kind}, got ${record.kind}`,
      });
    }
    if (entry.parentKey !== null && !ledger.deleted.has(entry.parentKey)) {
      const parentMatches = entries.get(entry.parentKey) ?? [];
      if (parentMatches.length === 0) {
        violations.push({
          invariant: 'missing-parent-record',
          device: device.id,
          detail: `${entry.label}: parent entry missing on this device`,
        });
      } else if (record.parent !== (parentMatches[0] as FreenetTimelineRecord).id) {
        violations.push({
          invariant: 'broken-parent-link',
          device: device.id,
          detail: `${entry.label}: parent id ${record.parent?.slice(0, 8) ?? 'null'} != parent record id ${(
            parentMatches[0] as FreenetTimelineRecord
          ).id.slice(0, 8)}`,
        });
      }
    }
    if (options.checkExtra === true && entry.extra !== undefined) {
      if (canonicalJson(record.extra ?? null) !== canonicalJson(entry.extra)) {
        violations.push({
          invariant: 'extra-lost',
          device: device.id,
          detail: `${entry.label}: extra ${canonicalJson(entry.extra)} became ${canonicalJson(
            record.extra ?? null,
          )}`,
        });
      }
    }
  }

  /* likes: unique author count converges to the real author set */
  const likesByTargetKey = new Map<string, { count: number; authors: string[] }>();
  for (const [targetKey, expectedAuthors] of ledger.likes) {
    if (ledger.deleted.has(targetKey)) continue;
    const targetRecords = entries.get(targetKey) ?? [];
    const targetId = targetRecords[0]?.id;
    if (targetId === undefined) continue;
    const summary = summarizeRecordLikes(visible, targetId, null);
    const authors = new Set<string>();
    for (const record of visible) {
      if (
        record.kind === 'like' &&
        record.parent === targetId &&
        record.author.length > 0
      ) {
        authors.add(record.author);
      }
    }
    const sortedAuthors = [...authors].sort();
    likesByTargetKey.set(targetKey, {
      count: summary.count,
      authors: sortedAuthors,
    });
    if (summary.count !== expectedAuthors.size) {
      violations.push({
        invariant: 'like-count',
        device: device.id,
        detail: `target ${targetKey.replace(/\u0000/g, '|')}: like count ${summary.count} != unique authors ${expectedAuthors.size}`,
      });
    }
    const expectedSorted = [...expectedAuthors].sort();
    if (canonicalJson(sortedAuthors) !== canonicalJson(expectedSorted)) {
      violations.push({
        invariant: 'like-authors',
        device: device.id,
        detail: `target ${targetKey.replace(/\u0000/g, '|')}: like authors ${sortedAuthors.join(',')} != expected ${expectedSorted.join(',')}`,
      });
    }
  }

  /* canonical signature for cross-device equality */
  const entryKeys = [...entries.keys()].sort();
  const sigLines: string[] = [];
  for (const key of entryKeys) {
    const list = entries.get(key) ?? [];
    for (const record of list) {
      const parentRecord =
        record.parent !== null ? byId.get(record.parent) : undefined;
      const parentRef =
        record.parent === null
          ? ''
          : parentRecord !== undefined
            ? entryKeyOf(
                parentRecord.kind,
                parentRecord.author,
                parentRecord.created_at,
                parentRecord.message,
              )
            : `?${record.parent}`;
      sigLines.push(
        `${key}|id=${record.id}|parent=${parentRef}|name=${record.name}|handle=${record.handle}|extra=${canonicalJson(
          record.extra ?? null,
        )}|comments=${record.comments_enabled === false ? '0' : '1'}`,
      );
    }
  }
  for (const [targetKey, like] of [...likesByTargetKey.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    sigLines.push(`like:${targetKey}:${like.authors.join(',')}`);
  }
  return {
    deviceId: device.id,
    readKind: device.lastReadKind,
    visible,
    entries,
    likesByTargetKey,
    signature: sigLines.join('\n'),
  };
}

export async function scanWorldInvariants(
  world: InvariantWorld,
  options: {
    pull?: boolean;
    deviceIds?: readonly string[];
    checkExtra?: boolean;
  } = {},
): Promise<ScanResult> {
  const ids = options.deviceIds ?? world.deviceIds();
  const violations: Violation[] = [];
  const snapshots: DeviceSnapshot[] = [];
  for (const id of ids) {
    const device = world.device(id);
    if (options.pull !== false && device.online && device.ringReady) {
      const result = await device.pull();
      if (result.kind === 'invalid') {
        violations.push({
          invariant: 'state-invalid',
          device: id,
          detail: 'loadFullStateDetailed returned invalid (would hide records on a fresh device)',
        });
      } else if (result.kind === 'error') {
        violations.push({
          invariant: 'state-read-error',
          device: id,
          detail: 'loadFullStateDetailed returned error',
        });
      }
    }
    snapshots.push(
      buildSnapshot(device, world.ledger, options, violations),
    );
  }
  const signatures = new Map<string, string>();
  for (const snap of snapshots) {
    const first = snapshots[0] as DeviceSnapshot;
    if (snap.deviceId !== first.deviceId && snap.signature !== first.signature) {
      violations.push({
        invariant: 'device-divergence',
        device: snap.deviceId,
        detail: `visible feed differs from ${first.deviceId}`,
      });
    }
    signatures.set(snap.deviceId, snap.signature);
  }
  return { ok: violations.length === 0, violations, snapshots };
}

/* ------------------------------------------------------------------------ */
/* Small utilities for scenarios                                             */
/* ------------------------------------------------------------------------ */

function summarizeViolations(violations: readonly Violation[]): string[] {
  return violations.map(
    (v) => `[${v.invariant}]${v.device ? ` ${v.device}:` : ''} ${v.detail}`,
  );
}

function makeResult(
  name: string,
  violations: Violation[],
  findings: string[] = [],
  gaps: GapFinding[] = [],
  details?: Record<string, unknown>,
): ScenarioResult {
  return {
    name,
    ok: violations.length === 0,
    violations,
    findings,
    gaps,
    ...(details !== undefined ? { details } : {}),
  };
}

function countByDevice(snapshots: readonly DeviceSnapshot[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const snap of snapshots) {
    let posts = 0;
    let replies = 0;
    for (const list of snap.entries.values()) {
      for (const record of list) {
        if (record.kind === 'post') posts += 1;
        else if (record.kind === 'reply') replies += 1;
      }
    }
    out[snap.deviceId] = { posts, replies, readKind: snap.readKind };
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Scenario 1: core multi-user / multi-device (invariants 1–3)               */
/* ------------------------------------------------------------------------ */

export async function scenarioCoreMultiUser(): Promise<ScenarioResult> {
  const world = new InvariantWorld(Date.UTC(2026, 11, 26, 12, 0, 0));
  try {
    addStandardDevices(world);
    await connectAll(world);
    const findings: string[] = [];

    const aPost = await publishPostAs(world, 'A1', 'A1: halo semua dari Yosia', {
      label: 'A1-post',
    });
    const bPost = await publishPostAs(world, 'B1', 'B1: halo dari Alice', {
      label: 'B1-post',
    });
    const cPost = await publishPostAs(world, 'C1', 'C1: halo dari Bob', {
      label: 'C1-post',
    });

    const bOnA = await publishReplyAs(world, 'B1', aPost, 'B1->A1: mantap', {
      label: 'B1-reply-A1',
    });
    await publishReplyAs(world, 'C1', aPost, 'C1->A1: setuju', {
      label: 'C1-reply-A1',
    });
    const aOnB = await publishReplyAs(world, 'A1', bPost, 'A1->B1: salam kenal', {
      label: 'A1-reply-B1',
    });
    await publishReplyAs(world, 'C1', bPost, 'C1->B1: hai Alice', {
      label: 'C1-reply-B1',
    });
    await publishReplyAs(world, 'B2', cPost, 'B2->C1: hello Bob', {
      label: 'B2-reply-C1',
    });
    const a2OnA = await publishReplyAs(world, 'A2', aPost, 'A2->A1: dari Android', {
      label: 'A2-reply-A1',
    });
    // Cross-comment: comment on a comment.
    await publishReplyAs(world, 'A1', bOnA, 'A1->B1(comment): terima kasih', {
      label: 'A1-reply-B1-comment',
    });

    // Re-publishing the exact same signed record must never duplicate it.
    await world.device('A1').client.publishRecord(aPost, '2026-12-26');
    await world.device('A1').client.publishRecord(aPost, '2026-12-26');
    // Refresh spam (60s reconciliation path) must never duplicate either.
    for (let i = 0; i < 3; i += 1) await resyncDevices(world);

    // Rename A and B, then re-sign every own post/comment (same v4 logical id,
    // newer name/handle wins the deterministic record order).
    world.setDisplayForUser('A', {
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
    });
    world.setDisplayForUser('B', {
      name: USERS.B.latestName,
      handle: USERS.B.latestHandle,
    });
    const reSignedA = await reSignAllOwnedBy(world, 'A');
    const reSignedB = await reSignAllOwnedBy(world, 'B');
    findings.push(`re-signed own records after rename: A=${reSignedA}, B=${reSignedB}`);
    // A second rename pass is idempotent (same id, same content).
    await reSignAllOwnedBy(world, 'A');
    await reSignAllOwnedBy(world, 'B');

    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    const violations = [...scan.violations];

    // Name convergence: every device shows the latest profile name for A/B.
    for (const snap of scan.snapshots) {
      for (const list of snap.entries.values()) {
        for (const record of list) {
          if (record.author === USERS.A.authorId && record.name !== USERS.A.latestName) {
            violations.push({
              invariant: 'stale-name',
              device: snap.deviceId,
              detail: `author A record shows "${record.name}" instead of "${USERS.A.latestName}"`,
            });
          }
          if (record.author === USERS.B.authorId && record.name !== USERS.B.latestName) {
            violations.push({
              invariant: 'stale-name',
              device: snap.deviceId,
              detail: `author B record shows "${record.name}" instead of "${USERS.B.latestName}"`,
            });
          }
        }
      }
    }

    // Projection integration: mergeFeedPosts / repliesByParent / mergeThreadComments
    // must not double posts or comments either.
    for (const snap of scan.snapshots) {
      const device = world.device(snap.deviceId);
      const remotePosts = snap.visible
        .filter((record) => record.kind === 'post')
        .map(freenetRecordToTimelinePost);
      const feed = mergeFeedPosts([], remotePosts, {
        selfAuthorId: device.identity.authorId,
      });
      const feedKeys = feed.map((post) =>
        entryKeyOf('post', post.authorId ?? '', post.createdAt, post.message),
      );
      if (new Set(feedKeys).size !== feedKeys.length) {
        violations.push({
          invariant: 'feed-duplicate',
          device: snap.deviceId,
          detail: 'mergeFeedPosts produced a duplicate post',
        });
      }
      if (feed.length < 3) {
        violations.push({
          invariant: 'feed-count',
          device: snap.deviceId,
          detail: `mergeFeedPosts returned ${feed.length} posts, expected at least 3 real posts`,
        });
      }
      for (const expectedKey of world.ledger.entries.keys()) {
        if (!expectedKey.startsWith('post\u0000')) continue;
        if (world.ledger.deleted.has(expectedKey)) continue;
        const entry = world.ledger.entries.get(expectedKey);
        const matches = feedKeys.filter((key) => key === expectedKey).length;
        if (entry !== undefined && matches !== 1) {
          violations.push({
            invariant: 'feed-missing-or-dup',
            device: snap.deviceId,
            detail: `feed projection of "${entry.label}" appears ${matches} times (expected 1)`,
          });
        }
      }
      const commentsByParent = repliesByParent(snap.visible);
      const aPostOnDevice = snap.visible.find(
        (record) => record.id === aPost.id && record.kind === 'post',
      );
      if (aPostOnDevice !== undefined) {
        const remoteComments = commentsByParent.get(aPostOnDevice.id) ?? [];
        const merged = mergeThreadComments([], remoteComments, {
          postId: aPostOnDevice.id,
          selfAuthorId: device.identity.authorId,
        });
        // aPost has 3 direct comments (B1, C1, A2).
        if (merged.length !== 3) {
          violations.push({
            invariant: 'comment-count',
            device: snap.deviceId,
            detail: `A1 post comments merged to ${merged.length}, expected 3`,
          });
        }
      }
    }

    return makeResult(
      'core-multiuser-multidevice',
      violations,
      findings,
      [],
      {
        perDevice: countByDevice(scan.snapshots),
        reSignedA,
        reSignedB,
        lastComment: a2OnA.message.length + bOnA.message.length + cPost.message.length,
      },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 2: concurrent writes / chunk rollover / same-ms branch           */
/* ------------------------------------------------------------------------ */

/** Deterministic high-entropy ASCII message (does not compress away). */
const ENTROPY_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ENTROPY_CODES = Array.from(ENTROPY_ALPHABET, (char) => char.charCodeAt(0));

export function highEntropyMessage(seed: number, length: number): string {
  let state = seed >>> 0;
  const codes = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    codes[i] = ENTROPY_CODES[((t ^ (t >>> 14)) >>> 26) & 63] as number;
  }
  return String.fromCharCode(...codes);
}

/** Fast EB2 block builder for groups already known to be < 200 KiB JSON. */
function buildSmallEb2BlocksFast(
  records: readonly FreenetTimelineRecord[],
): Eb2Block[] {
  if (records.length === 0) return [];
  const jsonText = JSON.stringify({ schema_version: 1, records });
  const payload = compressEb2Payload(jsonText);
  return [
    {
      encoded: [EB2_BLOCK_TAG_BROTLI, ...u32be(payload.length), ...payload],
      records: [...records],
      jsonBytes: utf8Length(jsonText),
    },
  ];
}

/**
 * Capacity cap that fits exactly ONE record's EB2 (brotli-compressed) stored
 * block and rejects a second one. Uses the real EB2 block size so rollover
 * fires on the same stored-byte accounting the contract enforces.
 */
function estimateSingleRecordBytes(
  device: MockDevice,
  options: { extra?: Record<string, unknown>; messageLen?: number } = {},
): number {
  const message = highEntropyMessage(424242, options.messageLen ?? 64);
  const extra = options.extra ?? {
    client_ver: 5,
    future_flag: true,
    nested: { generation: 'v4.2', schema_ver: 99 },
  };
  const post = device.signRecord({
    kind: 'post',
    created_at: 1_766_100_000_000,
    name: 'WorstCaseName',
    handle: '@worst_case_handle',
    message,
    parent: null,
    reply_to_copy: null,
    extra,
  });
  const reply = device.signRecord({
    kind: 'reply',
    created_at: 1_766_100_000_000,
    name: 'WorstCaseName',
    handle: '@worst_case_handle',
    message,
    parent: post.id,
    reply_to_copy: {
      id: post.id,
      author: post.author,
      name: post.name,
      handle: post.handle,
      message: post.message,
      created_at: post.created_at,
    },
    extra,
  });
  const postBlock = buildEb2Blocks([post])[0];
  const replyBlock = buildEb2Blocks([reply])[0];
  const maxBlock = Math.max(
    postBlock?.encoded.length ?? 0,
    replyBlock?.encoded.length ?? 0,
  );
  // State size = 7 (EB2 header) + block bytes; leave 10 bytes of headroom so
  // any single record fits while two records (~2 blocks) always overflow.
  return 7 + maxBlock + 10;
}

export async function scenarioConcurrentChunkRollover(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 9, 0, 0);
  const sizingWorld = new InvariantWorld(nowMs);
  const probe = sizingWorld.addDevice({ id: 'probe', user: 'A' });
  const cap = estimateSingleRecordBytes(probe, { messageLen: 50 });
  sizingWorld.dispose();

  const world = new InvariantWorld(nowMs, cap);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const findings: string[] = [];
    const violations: Violation[] = [];
    const day = utcDayLabel(nowMs);

    // Seed the initial chunk with one record (fills it).
    await publishPostAs(world, 'C1', 'C1: chunk0 fill', { label: 'chunk0-fill' });
    const T = nowMs + 10_000;
    world.setNow(T);

    // Both A1 and B1 hit the capacity cap at the SAME ms.
    const a1Over = await publishPostAs(world, 'A1', 'A1: overflow post', {
      createdAt: T,
      label: 'A1-overflow',
    });
    const b1Over = await publishPostAs(world, 'B1', 'B1: overflow post', {
      createdAt: T,
      label: 'B1-overflow',
    });
    // A comment on A1's overflow post also hits a full chunk at the same ms.
    await publishReplyAs(world, 'C1', a1Over, 'C1: overflow comment', {
      createdAt: T,
      label: 'C1-overflow-reply',
    });

    const labels = world.network.boardChunks('current', day) ?? [];
    findings.push(`board labels: ${labels.join(', ')}`);
    const expectedBase = initialChunkLabel(day);
    const branchBase = chunkLabelForMs(T);
    if (!labels.includes(expectedBase)) {
      violations.push({
        invariant: 'rollover-base-label',
        detail: `missing base label ${expectedBase}`,
      });
    }
    if (!labels.includes(branchBase)) {
      violations.push({
        invariant: 'rollover-chunk-label',
        detail: `missing rollover label ${branchBase}`,
      });
    }
    if (!labels.some((label) => label.startsWith(`${branchBase}-`))) {
      violations.push({
        invariant: 'rollover-branch-label',
        detail: `no same-ms branch label (${branchBase}-1) was created`,
      });
    }

    // Board CRDT set-union: two concurrent appends with stale views survive.
    const l1 = `${day} 23:00:00.000`;
    const l2 = `${day} 23:00:00.001`;
    const unionOk = await Promise.all([
      Promise.resolve(world.network.appendBoard('current', day, [l1])),
      Promise.resolve(world.network.appendBoard('current', day, [l2])),
    ]);
    const afterUnion = world.network.boardChunks('current', day) ?? [];
    if (
      !unionOk.every(Boolean) ||
      !afterUnion.includes(l1) ||
      !afterUnion.includes(l2)
    ) {
      violations.push({
        invariant: 'board-set-union',
        detail: 'board set-union lost a concurrently appended label',
      });
    }

    // Direct same-ms branch ordering check (real nextChunkLabel).
    const branch1 = nextChunkLabel(day, branchBase, T);
    const branch2 = nextChunkLabel(day, branch1 ?? branchBase, T);
    if (branch1 !== `${branchBase}-1` || branch2 !== `${branchBase}-2`) {
      violations.push({
        invariant: 'branch-label-order',
        detail: `nextChunkLabel branch mismatch: got ${branch1}, ${branch2}`,
      });
    }

    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    violations.push(...scan.violations);
    for (const snap of scan.snapshots) {
      const hasA = snap.entries.has(
        entryKeyOf('post', a1Over.author, a1Over.created_at, a1Over.message),
      );
      const hasB = snap.entries.has(
        entryKeyOf('post', b1Over.author, b1Over.created_at, b1Over.message),
      );
      if (!hasA || !hasB) {
        violations.push({
          invariant: 'rollover-missing',
          device: snap.deviceId,
          detail: `overflow records visible: A=${hasA}, B=${hasB}`,
        });
      }
    }
    return makeResult('concurrent-chunk-rollover', violations, findings, [], {
      capBytes: cap,
      labels: afterUnion,
    });
  } finally {
    world.dispose();
  }
}

/**
 * REAL 10 MiB (stored, brotli-compressed EB2) cap rollover: pre-fills a chunk
 * with high-entropy filler records (does not compress away) just below the
 * contract's MAX_STATE_BYTES stored-state cap, then proves the client switches
 * to a new chunk on CHUNK_CAPACITY_EXCEEDED without dropping data.
 */
export async function scenarioRealTenMiBCapRollover(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 10, 0, 0);
  const day = utcDayLabel(nowMs);
  const cap = FREENET_TIMELINE_MAX_STATE_BYTES;
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    const a1 = world.device('A1');
    const baseLabel = initialChunkLabel(day);
    const violations: Violation[] = [];
    const findings: string[] = [];

    const incomingMessage = highEntropyMessage(987_654_321, 360);
    const incomingRecord = a1.signRecord({
      kind: 'post',
      created_at: nowMs,
      name: USERS.A.initialName,
      handle: USERS.A.initialHandle,
      message: incomingMessage,
      parent: null,
      reply_to_copy: null,
    });
    const incomingBlock = buildEb2Blocks([incomingRecord])[0];
    if (incomingBlock === undefined) {
      throw new Error('setup error: incoming record produced no EB2 block');
    }
    const incomingBlockBytes = incomingBlock.encoded.length;

    // Grow the stored EB2 block set block-by-block until the NEXT single-record
    // block no longer fits under the 10 MiB stored cap. Filler records carry
    // deterministic high-entropy 360-byte messages so brotli cannot shrink them
    // away (stored state genuinely approaches 10 MiB).
    const blocks: Eb2Block[] = [];
    let storedBytes = 7; // b"EB2" + u32be block_count
    let fillerCount = 0;
    const makeFiller = (index: number): FreenetTimelineRecord =>
      a1.signRecord({
        kind: 'post',
        created_at: nowMs - 20_000_000 + index,
        name: 'F',
        handle: '@f',
        message: highEntropyMessage(100_000 + index, 360),
        parent: null,
        reply_to_copy: null,
      });
    const phaseSizes = [200, 25, 5, 1];
    for (const groupSize of phaseSizes) {
      for (;;) {
        const group: FreenetTimelineRecord[] = [];
        for (let j = 0; j < groupSize; j += 1) {
          group.push(makeFiller(fillerCount + j));
        }
        const groupBlocks = buildSmallEb2BlocksFast(group);
        let groupBytes = 0;
        for (const block of groupBlocks) groupBytes += block.encoded.length;
        if (storedBytes + groupBytes > cap) break;
        if (groupSize > 1 && storedBytes + groupBytes > cap - 20_000) break;
        blocks.push(...groupBlocks);
        fillerCount += groupSize;
        storedBytes += groupBytes;
      }
    }
    const serializedSeed = serializeEb2Blocks(blocks);
    if (serializedSeed.length !== storedBytes) {
      violations.push({
        invariant: 'ten-mib-setup',
        detail: `stored byte accounting mismatch: ${serializedSeed.length} != ${storedBytes}`,
      });
    }
    if (storedBytes > cap) {
      violations.push({
        invariant: 'ten-mib-setup',
        detail: `seed state ${storedBytes} exceeds cap ${cap}`,
      });
    }
    if (storedBytes + incomingBlockBytes <= cap) {
      violations.push({
        invariant: 'ten-mib-setup',
        detail: `incoming block (${incomingBlockBytes}B) would not overflow seed state ${storedBytes}B against cap ${cap}B`,
      });
    }
    world.network.seedBoard('current', day, [baseLabel]);
    world.network.seedChunkBlocks('current', baseLabel, blocks, {
      capBytes: cap,
    });
    const seededStateBytes =
      world.network.chunkStoredStateBytes('current', baseLabel)?.length ?? 0;
    findings.push(
      `filler records=${fillerCount}; seed stored EB2 state=${seededStateBytes}B (${blocks.length} blocks, brotli-compressed); incoming block=${incomingBlockBytes}B; cap=${cap}B`,
    );

    await a1.client.connect();
    const record = await publishPostAs(world, 'A1', incomingMessage, {
      createdAt: nowMs,
      label: 'after-10MiB',
    });
    const labels = world.network.boardChunks('current', day) ?? [];
    if (FREENET_TIMELINE_MAX_STATE_BYTES !== 10 * 1024 * 1024) {
      violations.push({
        invariant: 'ten-mib-constant',
        detail: `max state bytes is ${FREENET_TIMELINE_MAX_STATE_BYTES}`,
      });
    }
    if (labels.length < 2) {
      violations.push({
        invariant: 'ten-mib-rollover',
        detail: `expected a new chunk after overflow, board has ${labels.length} labels`,
      });
    }
    const newLabel = labels.find((label) => label !== baseLabel);
    const newChunkRecords =
      newLabel === undefined
        ? null
        : world.network.chunkRecords('current', newLabel);
    const landed =
      newChunkRecords?.some(
        (item) => item.id === record.id && item.message === record.message,
      ) ?? false;
    if (!landed) {
      violations.push({
        invariant: 'ten-mib-rollover',
        detail: 'published record did not land in the new chunk',
      });
    }
    if (newLabel !== undefined) {
      const newState = world.network.chunkStoredStateBytes('current', newLabel);
      const decoded = newState === null ? null : decodeEb2StateToJsonText(newState);
      if (decoded === null) {
        violations.push({
          invariant: 'ten-mib-new-chunk-decode',
          detail: 'new chunk EB2 state failed strict decode',
        });
      }
    }
    const view = await a1.pull();
    if (!view.records.some((item) => item.id === record.id)) {
      violations.push({
        invariant: 'ten-mib-rollover',
        detail: 'new record not visible after rollover read',
      });
    }
    findings.push(`board labels after overflow: ${labels.join(', ')}`);
    return makeResult(
      'real-10mib-capacity-rollover',
      violations,
      findings,
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 3: offline queue, UTC day boundary, peers:0 fresh device         */
/* ------------------------------------------------------------------------ */

export async function scenarioOfflineUtcBoundaryAndFreshDevice(): Promise<ScenarioResult> {
  const beforeMidnight = Date.UTC(2026, 11, 26, 23, 59, 59, 0);
  const world = new InvariantWorld(beforeMidnight);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const violations: Violation[] = [];
    const findings: string[] = [];

    // Baseline online records from A, B.
    const aPost = await publishPostAs(world, 'A1', 'A1: before midnight post', {
      createdAt: Date.UTC(2026, 11, 26, 20, 0, 0),
      label: 'A1-evening',
    });
    const bPost = await publishPostAs(world, 'B1', 'B1: evening post', {
      createdAt: Date.UTC(2026, 11, 26, 20, 5, 0),
      label: 'B1-evening',
    });
    await publishReplyAs(world, 'B1', aPost, 'B1: evening comment', {
      createdAt: Date.UTC(2026, 11, 26, 20, 10, 0),
      label: 'B1-evening-reply',
    });
    await resyncDevices(world);

    // Device C1 goes offline (peers:0) at 23:59:59 UTC and writes a post +
    // comment. Both must be queued, not dropped.
    const c1 = world.device('C1');
    c1.online = false;
    world.setNow(Date.UTC(2026, 11, 26, 23, 59, 59, 500));
    const offlinePost = await publishPostAs(world, 'C1', 'C1: 23:59:59 post', {
      createdAt: Date.UTC(2026, 11, 26, 23, 59, 59, 500),
      label: 'C1-offline-post',
    });
    const offlineReply = await publishReplyAs(world, 'C1', aPost, 'C1: 23:59:59 comment', {
      createdAt: Date.UTC(2026, 11, 26, 23, 59, 59, 900),
      label: 'C1-offline-reply',
    });
    if (c1.client.pendingPublishCount < 2) {
      violations.push({
        invariant: 'offline-queue',
        device: 'C1',
        detail: `expected 2 queued records while offline, got ${c1.client.pendingPublishCount}`,
      });
    }
    // Nothing from C1 should be on the network yet.
    const yesterdayRaw = world.network.allGenerationRecords('current');
    if (yesterdayRaw.some((record) => record.id === offlinePost.id)) {
      violations.push({
        invariant: 'offline-leak',
        device: 'C1',
        detail: 'offline post reached the network before reconnect',
      });
    }

    // Next UTC day 00:00:05: C1 comes back online and flushes its queue.
    world.setNow(Date.UTC(2026, 11, 27, 0, 0, 5, 0));
    c1.online = true;
    await c1.resync();
    if (c1.client.pendingPublishCount !== 0) {
      violations.push({
        invariant: 'offline-flush',
        device: 'C1',
        detail: `queue not flushed after reconnect: ${c1.client.pendingPublishCount} pending`,
      });
    }
    // Both records must land on YESTERDAY's (created_at) day board/chunks.
    const yesterdayBoard = world.network.boardChunks('current', '2026-12-26') ?? [];
    const todayBoard = world.network.boardChunks('current', '2026-12-27') ?? [];
    const recordInChunk = (
      label: string,
      id: string,
    ): boolean =>
      (world.network.chunkRecords('current', label) ?? []).some(
        (record) => record.id === id,
      );
    if (!yesterdayBoard.some((label) => recordInChunk(label, offlinePost.id))) {
      violations.push({
        invariant: 'utc-boundary-post',
        device: 'C1',
        detail: `offline post ${offlinePost.id.slice(0, 8)} did not land in the 2026-12-26 board`,
      });
    }
    if (!yesterdayBoard.some((label) => recordInChunk(label, offlineReply.id))) {
      violations.push({
        invariant: 'utc-boundary-reply',
        device: 'C1',
        detail: `offline comment ${offlineReply.id.slice(0, 8)} did not land in the 2026-12-26 board`,
      });
    }
    if (todayBoard.some((label) => recordInChunk(label, offlinePost.id))) {
      findings.push('offline post unexpectedly also in 2026-12-27 board');
    }

    // Fresh Device A2 starts with peers:0 (EmptyRing). Its read MUST report an
    // error, never a false "empty success" that wipes data.
    const a2 = world.device('A2');
    a2.restart();
    a2.ringReady = false;
    const offlineRead = await a2.pull();
    if (offlineRead.kind !== 'error') {
      violations.push({
        invariant: 'peers0-read',
        device: 'A2',
        detail: `peers:0 read should be error, got ${offlineRead.kind}`,
      });
    }
    // Ring joins: resync restores every user's past posts/comments.
    a2.ringReady = true;
    await a2.resync();
    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    violations.push(...scan.violations);
    findings.push(
      `after recovery todos: A/B/C posts=3, replies=3 expected; per-device=${JSON.stringify(
        countByDevice(scan.snapshots),
      )}`,
    );
    return makeResult(
      'offline-utc-boundary-fresh-device',
      violations,
      findings,
      [],
      { perDevice: countByDevice(scan.snapshots), bPostId: bPost.id.slice(0, 8) },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 4: delete one targeted record, no resurrection, no collateral    */
/* ------------------------------------------------------------------------ */

export async function scenarioDeleteAndNoResurrection(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 13, 0, 0);
  const docDay = utcDayLabel(nowMs);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const violations: Violation[] = [];

    const aPost = await publishPostAs(world, 'A1', 'A1: post with comments', {
      label: 'A1-post',
    });
    const bPost = await publishPostAs(world, 'B1', 'B1: keep me', {
      label: 'B1-post',
    });
    const cSpam = await publishReplyAs(world, 'C1', aPost, 'C1: SPAM to delete', {
      label: 'C1-spam',
    });
    await publishReplyAs(world, 'B1', aPost, 'B1: keep this comment', {
      label: 'B1-comment',
    });
    const cGood = await publishReplyAs(world, 'C1', bPost, 'C1: legit comment', {
      label: 'C1-legit',
    });
    await resyncDevices(world);

    // Record which chunk holds the spam before deleting.
    const spamChunkBefore = (world.network.boardChunks('current', docDay) ?? []).find(
      (label) =>
        (world.network.chunkRecords('current', label) ?? []).some(
          (record) => record.id === cSpam.id,
        ),
    );
    // Simulate another device having rolled over a later chunk on this day's
    // Board (the real CRDT append path), so the delete marker can land in a
    // DIFFERENT chunk than its target.
    const laterLabel = `${docDay} 13:05:00.000`;
    world.network.appendBoard('current', docDay, [laterLabel]);

    // Unauthorized delete: B1 tries to delete C1's legit comment. Must be
    // dropped by the real merge authorization rule; nothing vanishes.
    const unauthorizedMarker = await publishDeleteAs(world, 'B1', cGood, {
      createdAt: nowMs + 5000,
    });
    if (unauthorizedMarker.kind !== 'delete') {
      violations.push({
        invariant: 'delete-unauthorized-marker',
        detail: 'publishDeleteAs did not return the signed delete marker',
      });
    } else if (world.ledger.deleted.size !== 0) {
      violations.push({
        invariant: 'delete-unauthorized-ledger',
        detail: 'unauthorized delete marked the target deleted in the expected ledger',
      });
    }

    // Owner A deletes ONLY C1's spam comment from a fresh device (no parent
    // chunk map) so the delete marker lands in the last chunk of the day.
    const a2 = world.device('A2');
    a2.restart();
    await a2.client.connect();
    const deleteMarker = await publishDeleteAs(world, 'A2', cSpam, {
      forceLastChunk: true,
      createdAt: nowMs + 5000,
    });
    if (deleteMarker.kind !== 'delete') {
      violations.push({
        invariant: 'delete-marker',
        detail: 'owner delete marker was not created',
      });
    } else {
      const labels = world.network.boardChunks('current', docDay) ?? [];
      const markerChunk = labels.find((label) =>
        (world.network.chunkRecords('current', label) ?? []).some(
          (record) => record.id === deleteMarker.id,
        ),
      );
      if (
        markerChunk === undefined ||
        spamChunkBefore === undefined ||
        markerChunk === spamChunkBefore
      ) {
        violations.push({
          invariant: 'delete-chunk-separation',
          detail: `delete marker chunk ${markerChunk ?? 'missing'} must differ from spam chunk ${spamChunkBefore ?? 'missing'} (labels: ${labels.join(', ')})`,
        });
      }
    }

    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    violations.push(...scan.violations);
    // The unauthorized marker (returned by publishDeleteAs) must stay dropped
    // from every device's visible view and never hide its target.
    for (const snap of scan.snapshots) {
      if (snap.visible.some((record) => record.id === unauthorizedMarker.id)) {
        violations.push({
          invariant: 'delete-unauthorized-visible',
          device: snap.deviceId,
          detail: 'unauthorized delete marker is visible after read-time authorization filter',
        });
      }
    }

    // Delayed stale-block re-merge: the raw spam record still physically lives
    // in its original chunk (append-only blocks). Re-merging all raw chunk
    // records with the real merge rules must keep the deleted record hidden
    // and must not touch any other post/comment.
    const rawAll = world.network.allGenerationRecords('current');
    const reMerged = mergeTimelineRecords([], rawAll);
    const spamEntryKey = entryKeyOf('reply', cSpam.author, cSpam.created_at, cSpam.message);
    const spamVisibleAfterRemerge = reMerged.some(
      (record) =>
        record.kind === 'reply' &&
        entryKeyOf(record.kind, record.author, record.created_at, record.message) ===
          spamEntryKey,
    );
    if (spamVisibleAfterRemerge) {
      violations.push({
        invariant: 'deleted-resurrected',
        detail: 'stale chunk re-merge resurrected the deleted spam comment',
      });
    }
    const keptEntries = world.ledger.activeEntries();
    const reMergedEntries = new Set(
      reMerged
        .filter((record) => record.kind === 'post' || record.kind === 'reply')
        .map((record) => entryKeyOf(record.kind, record.author, record.created_at, record.message)),
    );
    for (const [key, entry] of keptEntries) {
      if (!reMergedEntries.has(key)) {
        violations.push({
          invariant: 'delete-collateral',
          detail: `re-merge lost unrelated ${entry.kind} "${entry.label}"`,
        });
      }
    }
    // Ensure the extra filler record is also in the ledger.
    return makeResult(
      'delete-no-resurrection',
      violations,
      [
        `spamChunk=${spamChunkBefore ?? 'n/a'}; remaining expected=${keptEntries.length}; raw records=${rawAll.length}`,
      ],
      [],
      {
        perDevice: countByDevice(scan.snapshots),
        cSpamVisibleOnA1: scan.snapshots[0]?.entries.has(spamEntryKey) ?? null,
        deleteMarkerId: deleteMarker?.id.slice(0, 8) ?? null,
      },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 4b: delete → purge → no resurrection + migration marker keep     */
/* ------------------------------------------------------------------------ */

export async function scenarioPurgeAndMarkerMigration(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 15, 30, 0);
  const T = Date.UTC(2026, 11, 25, 9, 0, 0);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const violations: Violation[] = [];
    const findings: string[] = [];
    const aPost = await publishPostAs(world, 'A1', 'A1: purge parent', {
      label: 'A1-purge-parent',
    });
    const bPost = await publishPostAs(world, 'B1', 'B1: keep post', {
      label: 'B1-keep-post',
    });
    const cSpam = await publishReplyAs(world, 'C1', aPost, 'C1: spam delete+purge', {
      label: 'C1-spam-delete-purge',
    });
    await publishReplyAs(world, 'B1', aPost, 'B1: keep comment', {
      label: 'B1-keep-comment',
    });
    await resyncDevices(world);

    // Owner deletes C's spam comment, then purges the delete marker itself.
    const deleteMarker = await publishDeleteAs(world, 'A1', cSpam, {
      createdAt: nowMs + 1000,
    });
    if (deleteMarker.kind !== 'delete') {
      violations.push({
        invariant: 'purge-delete-marker',
        detail: 'owner delete marker was not created',
      });
      return makeResult('purge-and-marker-migration', violations, findings);
    }
    await resyncDevices(world);
    const afterDelete = await scanWorldInvariants(world);
    violations.push(...afterDelete.violations);
    for (const snap of afterDelete.snapshots) {
      if (!snap.visible.some((record) => record.id === deleteMarker.id)) {
        violations.push({
          invariant: 'delete-marker-visible',
          device: snap.deviceId,
          detail: 'delete marker missing before purge',
        });
      }
    }

    const purgeRecord = await publishPurgeAs(world, 'A1', deleteMarker);
    if (purgeRecord === null) {
      violations.push({
        invariant: 'purge-marker',
        detail: 'purge marker was not created',
      });
      return makeResult('purge-and-marker-migration', violations, findings);
    }
    await resyncDevices(world);
    const afterPurge = await scanWorldInvariants(world);
    violations.push(...afterPurge.violations);
    for (const snap of afterPurge.snapshots) {
      const deleteMarkers = snap.visible.filter((r) => r.kind === 'delete');
      const purgeMarkers = snap.visible.filter((r) => r.kind === 'purge');
      if (deleteMarkers.length !== 0) {
        violations.push({
          invariant: 'purge-hides-delete-marker',
          device: snap.deviceId,
          detail: `${deleteMarkers.length} delete marker(s) still visible after purge`,
        });
      }
      if (!purgeMarkers.some((record) => record.id === purgeRecord.id)) {
        violations.push({
          invariant: 'purge-marker-visible',
          device: snap.deviceId,
          detail: 'purge marker not visible',
        });
      }
    }

    // Delayed raw-block re-merge: target stays hidden and the delete marker
    // stays purged (the append-only raw bytes still physically exist).
    const rawReMerge = mergeTimelineRecords(
      [],
      world.network.allGenerationRecords('current'),
    );
    const spamKey = entryKeyOf('reply', cSpam.author, cSpam.created_at, cSpam.message);
    const reMergedEntries = new Set(
      rawReMerge
        .filter((record) => record.kind === 'post' || record.kind === 'reply')
        .map((record) =>
          entryKeyOf(record.kind, record.author, record.created_at, record.message),
        ),
    );
    if (reMergedEntries.has(spamKey)) {
      violations.push({
        invariant: 'purge-target-resurrected',
        detail: 'stale raw re-merge revived the purged target spam',
      });
    }
    for (const [key, entry] of world.ledger.activeEntries()) {
      if (!reMergedEntries.has(key)) {
        violations.push({
          invariant: 'purge-collateral-loss',
          detail: `re-merge lost unrelated ${entry.kind} "${entry.label}"`,
        });
      }
    }
    if (rawReMerge.some((record) => record.kind === 'delete')) {
      violations.push({
        invariant: 'purge-delete-marker-remerge',
        detail: 'purged delete marker resurfaced after raw re-merge',
      });
    }

    // Retired-contract migration keeps delete+purge markers: a post deleted in
    // the retired state must stay hidden after migration and the purge marker
    // must survive while its delete marker stays purged.
    const signerA = personaSigner('A', 'current');
    const signerB = personaSigner('B', 'current');
    const signerC = personaSigner('C', 'current');
    const rPost = signerA.signRecord({
      kind: 'post',
      created_at: T,
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
      message: 'retired post deleted+purged before migration',
      parent: null,
      reply_to_copy: null,
    });
    const rDelete = signerA.signRecord({
      kind: 'delete',
      created_at: T + 100,
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
      message: 'delete',
      parent: rPost.id,
      reply_to_copy: null,
    });
    const rPurge = signerA.signRecord({
      kind: 'purge',
      created_at: T + 200,
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
      message: 'purge',
      parent: rDelete.id,
      reply_to_copy: null,
    });
    const rSurvivor = signerB.signRecord({
      kind: 'post',
      created_at: T + 300,
      name: USERS.B.initialName,
      handle: USERS.B.initialHandle,
      message: 'retired survivor post',
      parent: null,
      reply_to_copy: null,
    });
    const rReply = signerC.signRecord({
      kind: 'reply',
      created_at: T + 400,
      name: USERS.C.initialName,
      handle: USERS.C.initialHandle,
      message: 'retired survivor reply',
      parent: rSurvivor.id,
      reply_to_copy: {
        id: rSurvivor.id,
        author: rSurvivor.author,
        name: rSurvivor.name,
        handle: rSurvivor.handle,
        message: rSurvivor.message,
        created_at: rSurvivor.created_at,
      },
    });
    const retiredId = seedRetiredContract(world.network, 'gen-markers', [
      rPost,
      rDelete,
      rPurge,
      rSurvivor,
      rReply,
    ]);
    const rPostKey = world.ledger.registerPost('retired-deleted-post', rPost);
    world.ledger.markDeleted(rPostKey);
    const rSurvivorKey = world.ledger.registerPost('retired-survivor-post', rSurvivor);
    world.ledger.registerReply('retired-survivor-reply', rSurvivorKey, rReply);
    const migration = await runRetiredMigration(world, 'B2', [retiredId]);
    findings.push(
      `migration: verbatim=${migration.republishedVerbatim} reSigned=${migration.reSigned} failed=${migration.failed} lostOther=${migration.lostOtherAuthors}`,
    );
    if (migration.failed > 0 || migration.lostOtherAuthors > 0) {
      violations.push({
        invariant: 'purge-migration-failed',
        detail: `marker carry failed=${migration.failed} lostOther=${migration.lostOtherAuthors}`,
      });
    }
    await resyncDevices(world);
    const finalScan = await scanWorldInvariants(world);
    violations.push(...finalScan.violations);
    for (const snap of finalScan.snapshots) {
      if (snap.visible.some((record) => record.id === rPost.id)) {
        violations.push({
          invariant: 'purge-migration-resurrected',
          device: snap.deviceId,
          detail: 'retired deleted+purged post resurfaced after migration',
        });
      }
      if (snap.visible.some((record) => record.id === rDelete.id)) {
        violations.push({
          invariant: 'purge-migration-delete-visible',
          device: snap.deviceId,
          detail: 'retired purged delete marker resurfaced after migration',
        });
      }
      if (!snap.visible.some((record) => record.id === rPurge.id)) {
        violations.push({
          invariant: 'purge-migration-marker-lost',
          device: snap.deviceId,
          detail: 'retired purge marker was not carried by migration',
        });
      }
      const purgeMarkers = snap.visible.filter((r) => r.kind === 'purge');
      if (purgeMarkers.length !== 2) {
        violations.push({
          invariant: 'purge-marker-count',
          device: snap.deviceId,
          detail: `expected 2 purge markers (live + carried), got ${purgeMarkers.length}`,
        });
      }
    }
    findings.push(
      `final per-device=${JSON.stringify(countByDevice(finalScan.snapshots))}`,
    );
    return makeResult(
      'purge-and-marker-migration',
      violations,
      findings,
      [],
      { perDevice: countByDevice(finalScan.snapshots) },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 5: likes uniqueness under concurrent multi-user/multi-device     */
/* ------------------------------------------------------------------------ */

export async function scenarioLikesUniqueness(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 14, 0, 0);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const violations: Violation[] = [];
    const post = await publishPostAs(world, 'A1', 'A1: like target', {
      label: 'like-target',
    });
    // Concurrent likes from every device, including double-taps from same user.
    const T = nowMs + 1000;
    await Promise.all([
      publishLikeAs(world, 'A1', post, T),
      publishLikeAs(world, 'A2', post, T + 1),
      publishLikeAs(world, 'B1', post, T),
      publishLikeAs(world, 'B2', post, T + 2),
      publishLikeAs(world, 'C1', post, T),
    ]);
    // Re-taps from the same authors (different created_at, same v4 like id).
    await publishLikeAs(world, 'A1', post, T + 100);
    await publishLikeAs(world, 'A2', post, T + 101);
    await publishLikeAs(world, 'B1', post, T + 102);
    await publishLikeAs(world, 'B2', post, T + 103);
    await publishLikeAs(world, 'C1', post, T + 104);

    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    violations.push(...scan.violations);
    const targetKey = entryKeyOf('post', post.author, post.created_at, post.message);
    for (const snap of scan.snapshots) {
      const like = snap.likesByTargetKey.get(targetKey);
      if (like === undefined || like.count !== 3) {
        violations.push({
          invariant: 'like-uniqueness',
          device: snap.deviceId,
          detail: `expected 3 unique likes, got ${like?.count ?? 0}`,
        });
      }
      const activeA = summarizeRecordLikes(
        snap.visible,
        post.id,
        USERS.A.authorId,
      );
      if (!activeA.active) {
        violations.push({
          invariant: 'like-active',
          device: snap.deviceId,
          detail: 'A should see like as active',
        });
      }
    }
    return makeResult(
      'likes-uniqueness',
      violations,
      [`per-device=${JSON.stringify(countByDevice(scan.snapshots))}`],
      [],
      {
        likeCounts: scan.snapshots.map((snap) => ({
          device: snap.deviceId,
          likes: snap.likesByTargetKey.get(targetKey)?.count ?? 0,
        })),
      },
    );
  } finally {
    world.dispose();
  }
}

/**
 * Lenient retired-generation state decode (mirrors
 * `decode_retired_state_records`): accepts EB2 blocks (brotli) or legacy plain
 * JSON and KEEPS delete/purge markers AND tombstoned target records verbatim —
 * no delete/purge filtering here, only the current read path hides targets.
 */
function decodeRetiredStateJson(
  bytes: readonly number[] | Uint8Array,
): string | null {
  try {
    const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    if (view.length === 0 || isLegacyNullState(view)) {
      return JSON.stringify({ schema_version: 1, records: [] });
    }
    if (view[0] === EB2_MAGIC[0] && view[1] === EB2_MAGIC[1] && view[2] === EB2_MAGIC[2]) {
      const blocks = decodeEb2BlocksStrict(view, { requireSchemaOne: false });
      const records = blocks.flatMap((block) => block.records);
      return JSON.stringify({ schema_version: 1, records });
    }
    return decodeText(Array.from(view));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Retired contract seeding + migration drivers                              */
/* ------------------------------------------------------------------------ */

export interface RetiredChunkFixture {
  contractId: string;
  records: FreenetTimelineRecord[];
}

/** Seed a retired chunk contract; returns its exact retired contract id. */
export function seedRetiredContract(
  network: MockNetwork,
  label: string,
  records: readonly FreenetTimelineRecord[],
): string {
  const contractId = fakeInstanceId(`retired:${label}`);
  network.seedRetiredChunk(contractId, records);
  return contractId;
}

export async function runRetiredMigration(
  world: InvariantWorld,
  deviceId: string,
  retiredContractIds: readonly string[],
): Promise<MigrateRetiredContractsResult> {
  const device = world.device(deviceId);
  const existing = await device.client.loadFullStateDetailed();
  const existingRecords =
    existing.kind === 'ok' || existing.kind === 'empty'
      ? existing.state.records
      : null;
  return migrateRetiredContractsToCurrent({
    retiredContractIds,
    readOwnDisplay: async () => ({ ...device.display }),
    readContractState: async (contractId): Promise<RetiredStateRead> => {
      const read = await device.client.getContractRawState(contractId);
      if (read.kind === 'ok') return { kind: 'ok', bytes: read.bytes };
      if (read.kind === 'empty') return { kind: 'empty' };
      return { kind: 'error', reason: read.reason };
    },
    decodeRetiredStateBytes: async (bytes) => decodeRetiredStateJson(bytes),
    isRecordValid: async (record) => isRecordValidUnderCurrentRules(record),
    readExistingRecords: async () => existingRecords,
    publishRecord: async (record, day) =>
      device.client.publishRecordNow(record, day),
    fetchStatus: async () => ({
      unlocked: true,
      authorId: device.identity.authorId,
    }),
    signRecord: async (input) => device.signRecord(input),
    markerStore: device.markerStore,
    contractId: FREENET_DAILY_MIGRATION_BUCKET,
    currentChunkCodeHash: FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH,
    retiredLabelCandidates: [],
    retiredIdsForLabels: async () => [],
  });
}

/** A signer for seeding retired-generation records from a persona. */
function personaSigner(
  user: UserId,
  mode: SigningMode,
  display?: { name: string; handle: string },
): { signRecord(input: SignTimelineRecordInput): FreenetTimelineRecord } {
  const persona = USERS[user];
  const identity: DeviceIdentity = {
    authorId: persona.authorId,
    pubkey: persona.pubkey,
  };
  return {
    signRecord(input) {
      return signRecordFor({ signMode: mode, identity }, input);
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Scenario 6: retired migration with kasou twins + all authors              */
/* ------------------------------------------------------------------------ */

export async function scenarioRetiredMigrationValidV4(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);
  const T = Date.UTC(2026, 11, 25, 10, 0, 0);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const violations: Violation[] = [];
    const findings: string[] = [];

    const signerA = personaSigner('A', 'current');
    const signerB = personaSigner('B', 'current');
    const signerC = personaSigner('C', 'current');
    const aPost = signerA.signRecord({
      kind: 'post',
      created_at: T,
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
      message: 'A: retired valid post',
      parent: null,
      reply_to_copy: null,
    });
    const bPost = signerB.signRecord({
      kind: 'post',
      created_at: T + 1000,
      name: USERS.B.initialName,
      handle: USERS.B.initialHandle,
      message: 'B: retired valid post',
      parent: null,
      reply_to_copy: null,
    });
    const cReplyOnB = signerC.signRecord({
      kind: 'reply',
      created_at: T + 2000,
      name: USERS.C.initialName,
      handle: USERS.C.initialHandle,
      message: 'C: retired reply on B',
      parent: bPost.id,
      reply_to_copy: {
        id: bPost.id,
        author: bPost.author,
        name: bPost.name,
        handle: bPost.handle,
        message: bPost.message,
        created_at: bPost.created_at,
      },
    });
    const bReplyOnA = signerB.signRecord({
      kind: 'reply',
      created_at: T + 3000,
      name: USERS.B.initialName,
      handle: USERS.B.initialHandle,
      message: 'B: retired reply on A',
      parent: aPost.id,
      reply_to_copy: {
        id: aPost.id,
        author: aPost.author,
        name: aPost.name,
        handle: aPost.handle,
        message: aPost.message,
        created_at: aPost.created_at,
      },
    });
    const retiredId = seedRetiredContract(world.network, 'gen-v4-prev', [
      aPost,
      bPost,
      cReplyOnB,
      bReplyOnA,
    ]);
    // Register expected ledger from the retired records (they must all survive).
    world.ledger.registerPost('retired-A-post', aPost);
    const bKey = world.ledger.registerPost('retired-B-post', bPost);
    world.ledger.registerReply('retired-C-reply-B', bKey, cReplyOnB);
    const aKey = entryKeyOf('post', aPost.author, aPost.created_at, aPost.message);
    world.ledger.registerReply('retired-B-reply-A', aKey, bReplyOnA);

    // Every user's device runs its own migration pass (multi-device upgrade).
    const rA = await runRetiredMigration(world, 'A2', [retiredId]);
    const rB = await runRetiredMigration(world, 'B2', [retiredId]);
    const rC = await runRetiredMigration(world, 'C1', [retiredId]);
    findings.push(
      `A2 migrating=${rA.reSigned + rA.republishedVerbatim} lostOther=${rA.lostOtherAuthors}; B2 verbatim=${rB.republishedVerbatim} lostOther=${rB.lostOtherAuthors}; C1 verbatim=${rC.republishedVerbatim} lostOther=${rC.lostOtherAuthors}`,
    );
    // Idempotent re-run: no duplicate, no new record.
    const again = await runRetiredMigration(world, 'A2', [retiredId]);
    if (again.reSigned + again.republishedVerbatim > 0) {
      violations.push({
        invariant: 'migration-idempotent',
        detail: `second migration pass republished ${again.reSigned + again.republishedVerbatim} records`,
      });
    }

    await resyncDevices(world);
    const scan = await scanWorldInvariants(world);
    violations.push(...scan.violations);
    for (const snap of scan.snapshots) {
      // Parent link of C's reply to B's post must be intact.
      const cOnBKey = entryKeyOf(
        'reply',
        cReplyOnB.author,
        cReplyOnB.created_at,
        cReplyOnB.message,
      );
      const cOnBRecords = snap.entries.get(cOnBKey) ?? [];
      const bRecords = snap.entries.get(bKey) ?? [];
      if (
        cOnBRecords[0] === undefined ||
        bRecords[0] === undefined ||
        cOnBRecords[0].parent !== bRecords[0].id
      ) {
        violations.push({
          invariant: 'migration-parent-link',
          device: snap.deviceId,
          detail: 'C reply no longer points at B post',
        });
      }
    }
    return makeResult(
      'retired-migration-valid-v4',
      violations,
      findings,
      [],
      { perDevice: countByDevice(scan.snapshots) },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 7: upgrade with mixed versions (v4.2/v4.1/v4.0 + extra)          */
/* ------------------------------------------------------------------------ */

export async function scenarioUpgradeMixedVersions(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 16, 0, 0);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world, {
      A1: { version: 'v4.2' },
      A2: { version: 'v4.0' },
      B1: { version: 'v4.1' },
      B2: { version: 'v4.2' },
      C1: { version: 'v4.0' },
    });
    await connectAll(world);
    const violations: Violation[] = [];
    const findings: string[] = [];

    // Old-version devices post/comment first (no extra).
    const cPostOld = await publishPostAs(world, 'C1', 'C1(v4.0): old version post', {
      createdAt: nowMs,
      label: 'C1-old-post',
    });
    const bPostOld = await publishPostAs(world, 'B1', 'B1(v4.1): old version post', {
      createdAt: nowMs + 10,
      extra: { client_ver: 4.1 },
      label: 'B1-old-post',
    });
    await publishReplyAs(world, 'C1', bPostOld, 'C1(v4.0): comment on v4.1 post', {
      createdAt: nowMs + 20,
      label: 'C1-old-reply',
    });
    // New-version devices write v4 records with extra (future flags / nested).
    const extraA: Record<string, unknown> = {
      client_ver: 5,
      future_flag: true,
      schema_ver_future: 99,
      nested: { a: 1, b: ['x', 'y'] },
    };
    const extraB: Record<string, unknown> = {
      client_ver: 5,
      future_flag: true,
      rollback_safe: true,
    };
    const aPostNew = await publishPostAs(world, 'A1', 'A1(v4.2): new version post', {
      createdAt: nowMs + 30,
      extra: extraA,
      label: 'A1-new-post',
    });
    const bPostNew = await publishPostAs(world, 'B2', 'B2(v4.2): new version post', {
      createdAt: nowMs + 40,
      extra: extraB,
      label: 'B2-new-post',
    });
    await publishReplyAs(
      world,
      'A1',
      cPostOld,
      'A1(v4.2): new version comment on v4.0 post',
      { createdAt: nowMs + 50, extra: extraA, label: 'A1-new-reply' },
    );
    await publishReplyAs(
      world,
      'B2',
      aPostNew,
      'B2(v4.2): new version comment on v4.2 post',
      { createdAt: nowMs + 60, extra: extraB, label: 'B2-new-reply' },
    );
    // Old devices continue posting after new-version writes (mixed coexistence).
    await publishPostAs(
      world,
      'C1',
      'C1(v4.0): mixed-version post after upgrade writes',
      { createdAt: nowMs + 70, label: 'C1-mixed-post' },
    );
    await publishReplyAs(
      world,
      'B1',
      aPostNew,
      'B1(v4.1): mixed-version comment on v4.2 post',
      { createdAt: nowMs + 80, extra: { client_ver: 4.1 }, label: 'B1-mixed-reply' },
    );

    await resyncDevices(world);
    const mixedScan = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...mixedScan.violations);
    // Old v4.0 device MUST read v4.2 extra records intact and parse ok.
    for (const snap of mixedScan.snapshots) {
      if (snap.readKind === 'invalid') {
        violations.push({
          invariant: 'mixed-version-parse',
          device: snap.deviceId,
          detail: 'old version marked mixed-version state invalid',
        });
      }
    }
    findings.push(
      `mixed-version per-device=${JSON.stringify(countByDevice(mixedScan.snapshots))}`,
    );

    // All devices upgrade to v4.2 and restart.
    for (const device of world.devices.values()) {
      device.version = 'v4.2';
      device.restart();
      await device.client.connect();
    }
    await resyncDevices(world);
    const upgradedScan = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...upgradedScan.violations);

    // Sanity: every expected entry (old + new, all authors) is visible.
    const expectedCount = world.ledger.activeEntries().length;
    for (const snap of upgradedScan.snapshots) {
      let visibleEntries = 0;
      for (const [key, list] of snap.entries) {
        if (world.ledger.entries.has(key) && !world.ledger.deleted.has(key)) {
          visibleEntries += list.length;
        }
      }
      if (visibleEntries !== expectedCount) {
        violations.push({
          invariant: 'upgrade-count',
          device: snap.deviceId,
          detail: `visible expected entries ${visibleEntries} != ${expectedCount}`,
        });
      }
    }
    findings.push(`expected entries=${expectedCount}`);
    return makeResult(
      'upgrade-mixed-versions',
      violations,
      findings,
      [],
      {
        mixedPerDevice: countByDevice(mixedScan.snapshots),
        upgradedPerDevice: countByDevice(upgradedScan.snapshots),
      },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 8: intentional rollback v4.2 → v4.1 → v4.0 → back to v4.2        */
/* ------------------------------------------------------------------------ */

export async function scenarioRollbackResilience(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 17, 0, 0);
  // Small cap forces multiple chunks; verifies rollback across chunk states.
  const sizingWorld = new InvariantWorld(nowMs);
  const probe = sizingWorld.addDevice({ id: 'probe', user: 'A' });
  const cap = estimateSingleRecordBytes(probe, { messageLen: 70 }) + 100;
  sizingWorld.dispose();

  const world = new InvariantWorld(nowMs, cap);
  try {
    addStandardDevices(world, {
      A1: { version: 'v4.2' },
      A2: { version: 'v4.2' },
      B1: { version: 'v4.1' },
      B2: { version: 'v4.2' },
      C1: { version: 'v4.0' },
    });
    await connectAll(world);
    const violations: Violation[] = [];
    const findings: string[] = [];

    // Coexistence of three app generations on the same network.
    const extraV42: Record<string, unknown> = {
      client_ver: 5,
      future_flag: true,
      nested: { generation: 'v4.2', schema_ver: 99 },
    };
    // v4.1 only knows its own client_ver marker (future keys are stripped by
    // the version write profile).
    const extraV41: Record<string, unknown> = {
      client_ver: 4.1,
    };
    const aPost = await publishPostAs(world, 'A1', 'A1(v4.2): rollback test post', {
      createdAt: nowMs,
      extra: extraV42,
      label: 'A-v42-post',
    });
    const bPost = await publishPostAs(world, 'B1', 'B1(v4.1): rollback test post', {
      createdAt: nowMs + 10,
      extra: extraV41,
      label: 'B-v41-post',
    });
    const cPost = await publishPostAs(world, 'C1', 'C1(v4.0): rollback test post', {
      createdAt: nowMs + 20,
      label: 'C-v40-post',
    });
    await publishReplyAs(
      world,
      'A1',
      cPost,
      'A1(v4.2): rollback test comment',
      { createdAt: nowMs + 30, extra: extraV42, label: 'A-v42-reply' },
    );
    await publishReplyAs(
      world,
      'B1',
      aPost,
      'B1(v4.1): rollback test comment',
      { createdAt: nowMs + 40, extra: extraV41, label: 'B-v41-reply' },
    );
    await publishReplyAs(
      world,
      'C1',
      aPost,
      'C1(v4.0): rollback test comment',
      { createdAt: nowMs + 50, label: 'C-v40-reply' },
    );
    await publishLikeAs(world, 'A1', cPost, nowMs + 60);
    await publishPostAs(
      world,
      'A1',
      'A1(v4.2): second chunk post',
      { createdAt: nowMs + 70, extra: extraV42, label: 'A-v42-post-2' },
    );
    await resyncDevices(world);
    const baseline = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...baseline.violations);
    findings.push(
      `baseline chunks=${(world.network.boardChunks('current', utcDayLabel(nowMs)) ?? []).length}, per-device=${JSON.stringify(
        countByDevice(baseline.snapshots),
      )}`,
    );

    // ---- Rollback A1 to v4.1 (restart → fresh in-memory state) ----
    const a1 = world.device('A1');
    a1.version = 'v4.1';
    a1.restart();
    await a1.client.connect();
    const afterV41 = await a1.resync();
    if (afterV41.kind === 'invalid' || afterV41.kind === 'error') {
      violations.push({
        invariant: 'rollback-v41-read',
        device: 'A1',
        detail: `rolled-back v4.1 client read ${afterV41.kind}`,
      });
    }
    // v4.2 extra records must be readable with extra intact by the old client.
    const v42Res = afterV41.records.find((r) => r.id === aPost.id);
    if (
      v42Res === undefined ||
      canonicalJson(v42Res.extra ?? null) !== canonicalJson(extraV42)
    ) {
      violations.push({
        invariant: 'rollback-v41-extra',
        device: 'A1',
        detail: 'rolled-back v4.1 client lost or mangled a v4.2 extra record',
      });
    }
    await resyncDevices(world);
    const scanV41 = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...scanV41.violations);

    // Old v4.1 writes new post + comment while rolled back.
    world.setNow(nowMs + 100);
    const rollbackV41Post = await publishPostAs(
      world,
      'A1',
      'A1(v4.1 rollback): new post while rolled back',
      { createdAt: nowMs + 100, extra: { client_ver: 4.1 }, label: 'A-v41-rollback-post' },
    );
    const rollbackV41Reply = await publishReplyAs(
      world,
      'A1',
      aPost,
      'A1(v4.1 rollback): new comment while rolled back',
      {
        createdAt: nowMs + 110,
        extra: { client_ver: 4.1 },
        label: 'A-v41-rollback-reply',
      },
    );
    await resyncDevices(world, ['B2', 'B1', 'C1', 'A2']);
    const scanAfterV41Write = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...scanAfterV41Write.violations);
    // The rollback-written records must be visible and unique on v4.2 devices.
    for (const snap of scanAfterV41Write.snapshots) {
      const pKey = entryKeyOf(
        'post',
        rollbackV41Post.author,
        rollbackV41Post.created_at,
        rollbackV41Post.message,
      );
      if (!snap.entries.has(pKey)) {
        violations.push({
          invariant: 'rollback-v41-write-visible',
          device: snap.deviceId,
          detail: 'rollback-period post not visible',
        });
      }
    }

    // ---- Rollback A1 further to v4.0 ----
    a1.version = 'v4.0';
    a1.restart();
    await a1.client.connect();
    const afterV40 = await a1.resync();
    if (afterV40.kind === 'invalid' || afterV40.kind === 'error') {
      violations.push({
        invariant: 'rollback-v40-read',
        device: 'A1',
        detail: `rolled-back v4.0 client read ${afterV40.kind}`,
      });
    }
    world.setNow(nowMs + 120);
    const rollbackV40Post = await publishPostAs(
      world,
      'A1',
      'A1(v4.0 rollback): new post while rolled back',
      { createdAt: nowMs + 120, label: 'A-v40-rollback-post' },
    );
    const rollbackV40Reply = await publishReplyAs(
      world,
      'A1',
      bPost,
      'A1(v4.0 rollback): new comment while rolled back',
      { createdAt: nowMs + 130, label: 'A-v40-rollback-reply' },
    );
    await resyncDevices(world);
    const scanV40 = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...scanV40.violations);

    // ---- Upgrade A1 back to v4.2 and restart ----
    a1.version = 'v4.2';
    a1.restart();
    await a1.client.connect();
    const backToV42 = await a1.resync();
    if (backToV42.kind !== 'ok' && backToV42.kind !== 'empty') {
      violations.push({
        invariant: 'rollback-reupgrade-read',
        device: 'A1',
        detail: `re-upgraded v4.2 client read ${backToV42.kind}`,
      });
    }
    await resyncDevices(world);
    const finalScan = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...finalScan.violations);
    // Ensure rollback-period records survived the re-upgrade and are not doubled.
    for (const snap of finalScan.snapshots) {
      for (const record of [
        rollbackV41Post,
        rollbackV41Reply,
        rollbackV40Post,
        rollbackV40Reply,
      ]) {
        const key = entryKeyOf(
          record.kind === 'post' ? 'post' : 'reply',
          record.author,
          record.created_at,
          record.message,
        );
        const list = snap.entries.get(key) ?? [];
        if (list.length !== 1) {
          violations.push({
            invariant: 'rollback-reupgrade-count',
            device: snap.deviceId,
            detail: `rollback-period record ${record.message.slice(0, 24)} appears ${list.length} times (expected 1)`,
          });
        }
      }
    }
    findings.push(
      `rollback chunks=${(world.network.boardChunks('current', utcDayLabel(nowMs)) ?? []).length}, final per-device=${JSON.stringify(
        countByDevice(finalScan.snapshots),
      )}`,
    );
    return makeResult(
      'rollback-resilience',
      violations,
      findings,
      [],
      {
        baselinePerDevice: countByDevice(baseline.snapshots),
        finalPerDevice: countByDevice(finalScan.snapshots),
      },
    );
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 11: cold-cache fresh fetch × 10s budget × all versions           */
/* ------------------------------------------------------------------------ */

/** Strict per-device load budget (real measured elapsed AND modeled latency). */
export const COLD_LOAD_BUDGET_MS = 10_000;

/** Count of placeholders (`Kitsune-XXXX` / `@kitsune_xxxx`) anywhere in a view. */
function countPlaceholderLeaks(
  records: readonly FreenetTimelineRecord[],
): number {
  let leaks = 0;
  for (const record of records) {
    if (containsPlaceholderLeak(record.name) || containsPlaceholderLeak(record.handle)) {
      leaks += 1;
    }
  }
  return leaks;
}

export async function scenarioColdCacheFreshFetchBudget(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const t25 = Date.UTC(2026, 11, 25, 10, 0, 0);
  const day25 = utcDayLabel(t25);
  const world = new InvariantWorld(nowMs);
  const violations: Violation[] = [];
  const findings: string[] = [];
  const coldLoads: Array<Record<string, unknown>> = [];
  try {
    addStandardDevices(world);
    for (const user of ['A', 'B', 'C'] as const) {
      world.setDisplayForUser(user, {
        name: USERS[user].latestName,
        handle: USERS[user].latestHandle,
      });
    }
    await connectAll(world);

    // Data across two active days (yesterday + today) from A/B/C, including
    // v4.2 `extra` records and a real EB2 brotli schema_version 2 chunk.
    const aPost = await publishPostAs(
      world,
      'A1',
      'cold fetch: A post yesterday (v4.2 extra)',
      {
        createdAt: t25,
        label: 'cold-A-d25',
        extra: { client_ver: 5, future_flag: true, schema_ver_future: 99 },
      },
    );
    await publishReplyAs(world, 'B1', aPost, 'cold fetch: B reply yesterday', {
      createdAt: t25 + 5 * 60_000,
      label: 'cold-B-reply-d25',
    });
    await publishLikeAs(world, 'C1', aPost, t25 + 10 * 60_000);
    const bPost = await publishPostAs(world, 'B1', 'cold fetch: B post today', {
      createdAt: nowMs,
      label: 'cold-B-d26',
    });
    await publishReplyAs(world, 'A1', bPost, 'cold fetch: A reply today', {
      createdAt: nowMs + 60_000,
      label: 'cold-A-reply-d26',
    });
    await publishReplyAs(world, 'C1', bPost, 'cold fetch: C reply today (v4.0)', {
      createdAt: nowMs + 120_000,
      label: 'cold-C-reply-d26',
    });
    await publishLikeAs(world, 'A2', bPost, nowMs + 180_000);
    const cPost = await publishPostAs(world, 'C1', 'cold fetch: C post today (v4.0)', {
      createdAt: nowMs + 240_000,
      label: 'cold-C-d26',
    });
    await publishReplyAs(world, 'B2', cPost, 'cold fetch: B2 reply today (v4.2 extra)', {
      createdAt: nowMs + 300_000,
      label: 'cold-B2-reply-d26',
      extra: { client_ver: 5, future_flag: true },
    });
    await publishLikeAs(world, 'A1', cPost, nowMs + 360_000);
    const bExtraPost = await publishPostAs(
      world,
      'B2',
      'cold fetch: B2 v4.2 extra post today',
      {
        createdAt: nowMs + 420_000,
        label: 'cold-B2-extra-d26',
        extra: { client_ver: 5, future_flag: true, nested: { k: ['v'] } },
      },
    );
    await publishReplyAs(world, 'A1', bExtraPost, 'cold fetch: A1 v4.2 extra reply today', {
      createdAt: nowMs + 480_000,
      label: 'cold-A1-extra-reply-d26',
      extra: { client_ver: 5, future_flag: true },
    });

    // Real EB2 brotli-compressed chunk whose block envelope is schema_version 2
    // on yesterday's board, so every cold device version must read it.
    const b2 = world.device('B2');
    const schemaV2Extra: Record<string, unknown> = {
      client_ver: 5,
      schema_ver_future: 99,
    };
    const schemaV2Record = b2.signRecord({
      kind: 'post',
      created_at: t25 + 20 * 60_000,
      name: b2.display.name,
      handle: b2.display.handle,
      message: 'cold fetch: schema_version 2 chunk post',
      parent: null,
      reply_to_copy: null,
      extra: schemaV2Extra,
    });
    const schemaV2Label = `${day25} 10:20:00.000`;
    world.network.seedChunkBlocks(
      'current',
      schemaV2Label,
      buildEb2Blocks([schemaV2Record], 2),
    );
    world.network.appendBoard('current', day25, [schemaV2Label]);
    world.ledger.registerPost('cold-B-schema-v2', schemaV2Record, schemaV2Extra);

    // Window topology: 8 days, 6 empty (NotFound) + 2 active.
    const windowDays = recentUtcDays(nowMs, 7);
    const emptyDays = windowDays.filter(
      (day) => world.network.boardChunks('current', day) === null,
    );
    if (windowDays.length !== 8) {
      violations.push({
        invariant: 'cold-window-size',
        detail: `read window has ${windowDays.length} days (expected 8)`,
      });
    }
    if (emptyDays.length < 6 || emptyDays.length > 7) {
      violations.push({
        invariant: 'cold-window-empty-days',
        detail: `${emptyDays.length} empty (NotFound) days in the 8-day window (expected 6-7)`,
      });
    }

    let expectedPosts = 0;
    let expectedReplies = 0;
    for (const [, entry] of world.ledger.activeEntries()) {
      if (entry.kind === 'post') expectedPosts += 1;
      else expectedReplies += 1;
    }
    let expectedLikes = 0;
    for (const authors of world.ledger.likes.values()) expectedLikes += authors.size;

    // Two rounds: LAN-ish and WAN-ish modeled latency. Every round boots 9
    // brand-new devices (3 versions × 3 users) with empty memory/KV/localStorage.
    const rounds: ReadonlyArray<{ name: string; modelMs: number; realMs: number }> = [
      { name: 'lan', modelMs: 120, realMs: 5 },
      { name: 'wan', modelMs: 800, realMs: 25 },
    ];
    const versions: readonly VersionTag[] = ['v4.0', 'v4.1', 'v4.2'];
    const users: readonly UserId[] = ['A', 'B', 'C'];
    for (const round of rounds) {
      world.network.latencyModelMs = round.modelMs;
      world.network.latencyRealMs = round.realMs;
      const coldIds: string[] = [];
      const boots: Array<Promise<void>> = [];
      for (const version of versions) {
        for (const user of users) {
          const deviceId = `cold-${round.name}-${version}-${user}`;
          const device = world.addDevice({ id: deviceId, user, version });
          coldIds.push(deviceId);
          if (device.kv.map.size !== 0) {
            violations.push({
              invariant: 'cold-cache-kv-not-empty',
              device: deviceId,
              detail: `brand-new device KV already holds ${device.kv.map.size} key(s)`,
            });
          }
          if (device.client.getKnownRecords().length !== 0) {
            violations.push({
              invariant: 'cold-cache-memory-not-empty',
              device: deviceId,
              detail: 'brand-new client already knows records before any read',
            });
          }
          boots.push(
            (async () => {
              const startedAt = performance.now();
              let firstEmitAt: number | null = null;
              let firstEmitRecords = 0;
              let completedRequestsAtFirstEmit: number | null = null;
              let lastRecords: FreenetTimelineRecord[] = [];
              let emits = 0;
              const subscribed = await device.client.subscribe((records) => {
                emits += 1;
                const at = performance.now() - startedAt;
                if (firstEmitAt === null && records.length > 0) {
                  firstEmitAt = at;
                  firstEmitRecords = records.length;
                  completedRequestsAtFirstEmit = device.completedRequests;
                }
                lastRecords = records.slice();
              });
              const completionAt = performance.now() - startedAt;
              device.lastView = lastRecords;
              device.lastReadKind = lastRecords.length > 0 ? 'ok' : 'empty';
              const elapsedMs = Math.round(completionAt);
              const simulatedDelayMs = device.simulatedDelayMs;
              if (!subscribed) {
                violations.push({
                  invariant: 'cold-subscribe-failed',
                  device: deviceId,
                  detail: 'subscribe() returned false on a fresh device',
                });
              }
              const totalRequests = device.requestCount;
              const totalVisible = lastRecords.length;
              if (firstEmitAt === null) {
                violations.push({
                  invariant: 'cold-progressive-no-emit',
                  device: deviceId,
                  detail: 'no records were emitted to the live listener',
                });
              } else {
                if (!(firstEmitAt < completionAt)) {
                  violations.push({
                    invariant: 'cold-progressive-first-emit-not-before-complete',
                    device: deviceId,
                    detail: `first emit ${firstEmitAt.toFixed(1)}ms was not before completion ${completionAt.toFixed(1)}ms`,
                  });
                }
                if (
                  completedRequestsAtFirstEmit === null ||
                  !(completedRequestsAtFirstEmit < totalRequests)
                ) {
                  violations.push({
                    invariant: 'cold-progressive-first-emit-not-early-requests',
                    device: deviceId,
                    detail: `completed requests at first emit ${completedRequestsAtFirstEmit ?? 'n/a'} of ${totalRequests}: first emit must fire before the remaining days' empty GETs finish`,
                  });
                }
                if (!(firstEmitRecords < totalVisible)) {
                  violations.push({
                    invariant: 'cold-progressive-first-emit-partial-records',
                    device: deviceId,
                    detail: `first emit carried ${firstEmitRecords} of ${totalVisible} records: active days must arrive progressively`,
                  });
                }
              }
              if (emits < 2) {
                violations.push({
                  invariant: 'cold-progressive-emits-too-few',
                  device: deviceId,
                  detail: `only ${emits} emit(s) fired (expected >= 2 progressive updates)`,
                });
              }
              if (elapsedMs > COLD_LOAD_BUDGET_MS) {
                violations.push({
                  invariant: 'cold-load-budget-elapsed',
                  device: deviceId,
                  detail: `measured load ${elapsedMs}ms exceeds ${COLD_LOAD_BUDGET_MS}ms`,
                });
              }
              if (simulatedDelayMs > COLD_LOAD_BUDGET_MS) {
                violations.push({
                  invariant: 'cold-load-budget-simulated',
                  device: deviceId,
                  detail: `modeled simulated delay ${simulatedDelayMs}ms exceeds ${COLD_LOAD_BUDGET_MS}ms`,
                });
              }
              if (device.maxConcurrentRequests < 2) {
                violations.push({
                  invariant: 'cold-load-not-parallel',
                  device: deviceId,
                  detail: `peak in-flight requests ${device.maxConcurrentRequests} (expected >= 2 parallel day reads)`,
                });
              }
              const posts = lastRecords.filter((r) => r.kind === 'post').length;
              const replies = lastRecords.filter((r) => r.kind === 'reply').length;
              const likes = lastRecords.filter((r) => r.kind === 'like').length;
              if (posts !== expectedPosts) {
                violations.push({
                  invariant: 'cold-post-count',
                  device: deviceId,
                  detail: `visible posts ${posts} != ledger ${expectedPosts}`,
                });
              }
              if (replies !== expectedReplies) {
                violations.push({
                  invariant: 'cold-reply-count',
                  device: deviceId,
                  detail: `visible replies ${replies} != ledger ${expectedReplies}`,
                });
              }
              if (likes !== expectedLikes) {
                violations.push({
                  invariant: 'cold-like-count',
                  device: deviceId,
                  detail: `visible likes ${likes} != ledger ${expectedLikes}`,
                });
              }
              const leaks = countPlaceholderLeaks(lastRecords);
              if (leaks > 0) {
                violations.push({
                  invariant: 'cold-placeholder-leak',
                  device: deviceId,
                  detail: `${leaks} visible record(s) leak a placeholder handle/name`,
                });
              }
              coldLoads.push({
                round: round.name,
                device: deviceId,
                user,
                version,
                elapsedMs,
                simulatedDelayMs,
                requestCount: device.requestCount,
                maxConcurrentRequests: device.maxConcurrentRequests,
                firstEmitMs: firstEmitAt === null ? null : Math.round(firstEmitAt * 10) / 10,
                completionMs: Math.round(completionAt * 10) / 10,
                progressive: firstEmitAt !== null && firstEmitAt < completionAt,
                emits,
                firstEmitRecords,
                totalVisible,
                totalRequests,
                completedRequestsAtFirstEmit,
                visiblePosts: posts,
                visibleReplies: replies,
                visibleLikes: likes,
              });
            })(),
          );
        }
      }
      await Promise.all(boots);
      // Full ledger/duplicate/phantom/divergence scan over all 9 fresh devices.
      const scan = await scanWorldInvariants(world, {
        pull: false,
        deviceIds: coldIds,
        checkExtra: true,
      });
      violations.push(...scan.violations);
    }

    const maxElapsed = coldLoads.reduce(
      (max, load) => Math.max(max, Number(load.elapsedMs)),
      0,
    );
    const maxSimulated = coldLoads.reduce(
      (max, load) => Math.max(max, Number(load.simulatedDelayMs)),
      0,
    );
    findings.push(
      `cold boots=${coldLoads.length} (2 rounds × 3 versions × 3 users), emptyDays=${emptyDays.length}/8, maxElapsedMs=${maxElapsed}, maxSimulatedDelayMs=${maxSimulated}, budget=${COLD_LOAD_BUDGET_MS}ms`,
    );
    return makeResult('cold-cache-fresh-fetch-budget', violations, findings, [], {
      budgetMs: COLD_LOAD_BUDGET_MS,
      windowDays,
      emptyDays,
      expectedPosts,
      expectedReplies,
      expectedLikes,
      maxElapsedMs: maxElapsed,
      maxSimulatedDelayMs: maxSimulated,
      coldLoads,
    });
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Scenario 12: mock profile churn × placeholder eradication × version roll  */
/* ------------------------------------------------------------------------ */

/** Adjacent entries are always distinct; the last equals USERS[*].latest*. */
const PROFILE_CHURN_DISPLAYS: Record<
  UserId,
  ReadonlyArray<{ name: string; handle: string }>
> = {
  A: [
    { name: 'Yoshia Kefasu', handle: '@yosiakefas' },
    { name: 'Yoshia K. Kei', handle: '@yosia_kei' },
    { name: 'Yosi Kefasu', handle: '@yosi_k' },
    { name: 'Yoshia Kefasu JP', handle: '@yosiakefas_jp' },
    { name: 'Yoshia Kei', handle: '@yoshia_kei' },
    { name: 'Yoshia Kefasu', handle: '@yosiakefas' },
  ],
  B: [
    { name: 'Alice Sato', handle: '@alice_sato' },
    { name: 'Alice S.', handle: '@alice_s' },
    { name: 'Alicia Sato', handle: '@alicia_sato' },
    { name: 'Alice Tanaka', handle: '@alice_tanaka' },
    { name: 'Alice S. Ito', handle: '@alice_s_ito' },
    { name: 'Alice Sato', handle: '@alice_sato' },
  ],
  C: [
    { name: 'Bob', handle: '@bob' },
    { name: 'Bob Suzuki', handle: '@bob_suzuki' },
    { name: 'Bobby S.', handle: '@bob_s' },
    { name: 'Robert Bob', handle: '@robert_bob' },
    { name: 'Bob T.', handle: '@bob_t' },
    { name: 'Bob', handle: '@bob' },
  ],
};

/** Highest-version writable device of a user (mirrors reSignAllOwnedBy). */
export function pickWritableDeviceForUser(
  world: InvariantWorld,
  user: UserId,
): MockDevice | null {
  const rank: Record<VersionTag, number> = { 'v4.0': 0, 'v4.1': 1, 'v4.2': 2 };
  const candidates = [...world.devices.values()].filter(
    (device) => device.user === user && device.canWrite(),
  );
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      rank[b.version] - rank[a.version] ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return candidates[0] ?? null;
}

/** Refresh the expected ledger's record objects (new ids/parents) from a view. */
export function refreshLedgerRecordsFromView(
  world: InvariantWorld,
  deviceId: string,
): void {
  const device = world.device(deviceId);
  for (const record of device.lastView) {
    if (record.kind !== 'post' && record.kind !== 'reply') continue;
    world.ledger.updateRecord(record);
  }
}

function visibleIdSets(device: MockDevice): {
  posts: string[];
  replies: string[];
  likes: string[];
  rawPosts: number;
  rawReplies: number;
  rawLikes: number;
} {
  const collect = (kind: string): string[] =>
    device.lastView
      .filter((record) => record.kind === kind)
      .map((record) => record.id)
      .sort();
  const rawPosts = collect('post');
  const rawReplies = collect('reply');
  const rawLikes = collect('like');
  return {
    posts: [...new Set(rawPosts)].sort(),
    replies: [...new Set(rawReplies)].sort(),
    likes: [...new Set(rawLikes)].sort(),
    rawPosts: rawPosts.length,
    rawReplies: rawReplies.length,
    rawLikes: rawLikes.length,
  };
}

export async function scenarioProfileChurnAndVersionRollback(): Promise<ScenarioResult> {
  const nowMs = Date.UTC(2026, 11, 26, 14, 0, 0);
  const T = Date.UTC(2026, 11, 25, 8, 0, 0);
  const world = new InvariantWorld(nowMs);
  const violations: Violation[] = [];
  const findings: string[] = [];
  const profileNetwork = new MockProfileNetwork();
  const profileContext: ProfileVerificationContext = {
    network: profileNetwork,
    clients: new Map(),
    caches: new Map(),
  };
  const expectations = new Map<string, ExpectedProfileTarget>();
  const likeIds: string[] = [];
  let finalPerDevice: Record<string, unknown> = {};
  let profileUpdates = 0;
  try {
    addStandardDevices(world);
    await connectAll(world);
    const allUsers: readonly UserId[] = ['A', 'B', 'C'];
    for (const user of allUsers) {
      profileNetwork.registerAuthor(USERS[user].authorId);
    }

    // ---- 4-byte "null" empty profile contract tolerance ----
    for (const user of allUsers) {
      const instanceId = profileNetwork.instanceFor(USERS[user].authorId);
      const raw = profileNetwork.rawBytes(instanceId);
      if (raw.length !== 4 || decodeText(raw).trim() !== 'null') {
        violations.push({
          invariant: 'profile-null-4byte-state',
          detail: `author ${user} contract seed is ${raw.length}B "${decodeText(raw)}" (expected 4B "null")`,
        });
      }
      if (!isEmptyFreenetProfileState(raw)) {
        violations.push({
          invariant: 'profile-empty-state-predicate',
          detail: `isEmptyFreenetProfileState rejected the 4-byte "null" state for author ${user}`,
        });
      }
    }
    if (parseFreenetProfileState(encodeJson(null)) !== null) {
      violations.push({
        invariant: 'profile-parse-null-state',
        detail: 'parseFreenetProfileState(4-byte null) must be null (unpublished)',
      });
    }
    if (
      !isPlaceholderHandle('@kitsune_ljsv') ||
      !isPlaceholderName('Kitsune-LJSV') ||
      !isPlaceholderName('@kitsune_ljsv')
    ) {
      violations.push({
        invariant: 'placeholder-predicate',
        detail: 'isPlaceholderHandle / isPlaceholderName did not recognise @kitsune_ljsv / Kitsune-LJSV',
      });
    }
    const placeholderNorm = normalizeProfileDisplay('Kitsune-LJSV', '@kitsune_ljsv');
    if (placeholderNorm.name !== '' || placeholderNorm.handle !== '') {
      violations.push({
        invariant: 'placeholder-normalize-display',
        detail: `legacy placeholder normalized to "${placeholderNorm.name}" ${placeholderNorm.handle} (expected empty)`,
      });
    }
    const placeholderCard = postDisplay(
      {
        authorId: USERS.A.authorId,
        authorName: 'Kitsune-LJSV',
        authorHandle: '@kitsune_ljsv',
      },
      new Map(),
    );
    if (placeholderCard.name !== '' || placeholderCard.handle !== '') {
      violations.push({
        invariant: 'placeholder-post-display',
        detail: `postDisplay leaked placeholder "${placeholderCard.name}" ${placeholderCard.handle}`,
      });
    }
    for (const device of world.devices.values()) {
      const client = ensureProfileClient(profileContext, device.id);
      for (const user of allUsers) {
        const instanceId = profileNetwork.instanceFor(USERS[user].authorId);
        const read = await client.getState(instanceId, USERS[user].authorId);
        if (!read.ok || read.state !== null) {
          violations.push({
            invariant: 'profile-null-state-read',
            device: device.id,
            detail: `4-byte "null" profile contract read as ${JSON.stringify(read)} (expected ok/unpublished)`,
          });
        }
        const profile = await client.getProfile(instanceId, USERS[user].authorId);
        if (profile !== null) {
          violations.push({
            invariant: 'profile-null-profile-read',
            device: device.id,
            detail: '4-byte "null" profile contract parsed as a profile',
          });
        }
      }
    }
    {
      const missingInstance = fakeInstanceId('profile:missing-instance');
      const read = await ensureProfileClient(profileContext, 'A1').getState(
        missingInstance,
        USERS.A.authorId,
      );
      if (!read.ok || read.state !== null) {
        violations.push({
          invariant: 'profile-missing-state-read',
          detail: 'absent profile contract must read as unpublished (ok/state null), not invalid',
        });
      }
    }

    // ---- Initial content: old placeholder posts/comments + B/C posts + likes ----
    world.setNow(T);
    const aPastPlaceholder = await publishPostAs(
      world,
      'A1',
      'profile churn: A past post signed with old placeholder',
      { createdAt: T, label: 'A-past-placeholder' },
    );
    await publishReplyAs(
      world,
      'A1',
      aPastPlaceholder,
      'profile churn: A past comment signed with old placeholder',
      { createdAt: T + 30_000, label: 'A-past-comment-placeholder' },
    );
    const bPast = await publishPostAs(world, 'B1', 'profile churn: B past post', {
      createdAt: T + 60_000,
      label: 'B-past',
    });
    const cPast = await publishPostAs(world, 'C1', 'profile churn: C past post', {
      createdAt: T + 90_000,
      label: 'C-past',
    });
    likeIds.push((await publishLikeAs(world, 'B1', aPastPlaceholder, T + 120_000)).id);
    likeIds.push((await publishLikeAs(world, 'C1', bPast, T + 150_000)).id);
    likeIds.push((await publishLikeAs(world, 'A1', cPast, T + 180_000)).id);

    // ---- Retired old-id generation with placeholder A records (incl. twin) ----
    const signerA = personaSigner('A', 'old-id');
    const signerB = personaSigner('B', 'old-id');
    const signerC = personaSigner('C', 'old-id');
    const twinOld = signerA.signRecord({
      kind: 'post',
      created_at: T - 180_000,
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: 'retired: A old-contract placeholder twin',
      parent: null,
      reply_to_copy: null,
    });
    const twinReal = signerA.signRecord({
      kind: 'post',
      created_at: T - 180_000,
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
      message: 'retired: A old-contract placeholder twin',
      parent: null,
      reply_to_copy: null,
    });
    const aRetPost = signerA.signRecord({
      kind: 'post',
      created_at: T - 120_000,
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: 'retired: A old-contract post (placeholder)',
      parent: null,
      reply_to_copy: null,
    });
    const aRetReply = signerA.signRecord({
      kind: 'reply',
      created_at: T - 90_000,
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: 'retired: A old-contract comment (placeholder)',
      parent: aRetPost.id,
      reply_to_copy: {
        id: aRetPost.id,
        author: aRetPost.author,
        name: aRetPost.name,
        handle: aRetPost.handle,
        message: aRetPost.message,
        created_at: aRetPost.created_at,
      },
    });
    const bRetPost = signerB.signRecord({
      kind: 'post',
      created_at: T - 60_000,
      name: USERS.B.initialName,
      handle: USERS.B.initialHandle,
      message: 'retired: B old-contract post',
      parent: null,
      reply_to_copy: null,
    });
    const cRetReply = signerC.signRecord({
      kind: 'reply',
      created_at: T - 30_000,
      name: USERS.C.initialName,
      handle: USERS.C.initialHandle,
      message: 'retired: C old-contract comment on B',
      parent: bRetPost.id,
      reply_to_copy: {
        id: bRetPost.id,
        author: bRetPost.author,
        name: bRetPost.name,
        handle: bRetPost.handle,
        message: bRetPost.message,
        created_at: bRetPost.created_at,
      },
    });
    const retiredId = seedRetiredContract(world.network, 'profile-churn-old-id', [
      twinOld,
      twinReal,
      aRetPost,
      aRetReply,
      bRetPost,
      cRetReply,
    ]);
    world.ledger.registerPost('retired-A-twin', twinOld);
    const aRetKey = world.ledger.registerPost('retired-A-post', aRetPost);
    world.ledger.registerReply('retired-A-comment', aRetKey, aRetReply);
    const bRetKey = world.ledger.registerPost('retired-B-post', bRetPost);
    world.ledger.registerReply('retired-C-reply', bRetKey, cRetReply);

    // ---- Profile publication helper (real FreenetProfileClient) ----
    const applyProfileCycle = async (cycle: number): Promise<void> => {
      world.setNow(nowMs + cycle * 60_000);
      for (const user of allUsers) {
        const display = PROFILE_CHURN_DISPLAYS[user][cycle];
        if (display === undefined) {
          violations.push({
            invariant: 'profile-cycle-missing',
            detail: `no display fixture for ${user} cycle ${cycle}`,
          });
          continue;
        }
        profileUpdates += 1;
        const profile = makeMockProfile(
          user,
          profileUpdates,
          display.name,
          display.handle,
          world.now() + profileUpdates,
        );
        const writer = pickWritableDeviceForUser(world, user);
        if (writer === null) {
          violations.push({
            invariant: 'profile-publisher-missing',
            detail: `no writable device for ${user}`,
          });
          continue;
        }
        const client = ensureProfileClient(profileContext, writer.id);
        const published = await profileNetwork.publishProfile(
          client,
          USERS[user].authorId,
          profile,
        );
        if (!published) {
          violations.push({
            invariant: 'profile-publish-failed',
            detail: `${user} profile v${profile.version} was not accepted`,
          });
        }
        expectations.set(USERS[user].authorId, {
          version: profile.version,
          display: profileDisplayFrom(profile),
          avatar: profile.avatar ?? '',
        });
        world.setDisplayForUser(user, {
          name: display.name,
          handle: display.handle,
        });
      }
    };

    await applyProfileCycle(0);
    // Stale (non-increasing) profile version must be refused by the contract
    // and must never overwrite the latest profile.
    {
      const latestA = expectations.get(USERS.A.authorId);
      if (latestA !== undefined) {
        const staleProfile = makeMockProfile(
          'A',
          latestA.version,
          'Stale Name',
          '@stale_name',
          world.now() + 999_999,
        );
        const staleClient = ensureProfileClient(profileContext, 'A2');
        const accepted = await profileNetwork.publishProfile(
          staleClient,
          USERS.A.authorId,
          staleProfile,
        );
        if (accepted) {
          violations.push({
            invariant: 'profile-stale-publish',
            detail: 'non-increasing profile version was accepted',
          });
        }
        const still = await profileNetwork.readProfile(staleClient, USERS.A.authorId);
        const stillDisplay = still === null ? null : profileDisplayFrom(still);
        if (
          stillDisplay === null ||
          stillDisplay.name !== latestA.display.name ||
          stillDisplay.handle !== latestA.display.handle
        ) {
          violations.push({
            invariant: 'profile-stale-overwrote',
            detail: 'a rejected stale profile replaced the latest profile',
          });
        }
      }
    }

    // Immediately after the first publish from 4-byte "null" contracts, every
    // device must already see the latest profile (no stale cache).
    await resyncDevices(world);
    violations.push(
      ...(await verifyProfileDisplays(world, profileContext, expectations, {
        stage: 'immediate-after-publish',
        allowRawPlaceholderRecords: true,
      })),
    );

    // ---- Retired migration driving readOwnDisplay + placeholder-first sort ----
    const migrateA = await runRetiredMigration(world, 'A1', [retiredId]);
    const migrateB = await runRetiredMigration(world, 'B2', [retiredId]);
    const migrateC = await runRetiredMigration(world, 'C1', [retiredId]);
    if (migrateA.failed + migrateB.failed + migrateC.failed > 0) {
      violations.push({
        invariant: 'profile-migration-failed',
        detail: `migrated failed counts A=${migrateA.failed} B=${migrateB.failed} C=${migrateC.failed}`,
      });
    }
    const migrateAgain = await runRetiredMigration(world, 'A1', [retiredId]);
    if (migrateAgain.reSigned + migrateAgain.republishedVerbatim > 0) {
      violations.push({
        invariant: 'profile-migration-idempotent',
        detail: `second migration pass republished ${migrateAgain.reSigned + migrateAgain.republishedVerbatim} record(s)`,
      });
    }
    await resyncDevices(world);
    refreshLedgerRecordsFromView(world, 'A1');
    // Re-sign every own post/comment with the latest profile display.
    for (const user of allUsers) await reSignAllOwnedBy(world, user);

    const expectedLedgerIdSets = (): {
      posts: string[];
      replies: string[];
      likes: string[];
    } => {
      const posts: string[] = [];
      const replies: string[] = [];
      for (const [key, entry] of world.ledger.activeEntries()) {
        const record = world.ledger.recordsByEntryKey.get(key);
        if (record === undefined) continue;
        if (entry.kind === 'post') posts.push(record.id);
        else replies.push(record.id);
      }
      return {
        posts: [...new Set(posts)].sort(),
        replies: [...new Set(replies)].sort(),
        likes: [...new Set(likeIds)].sort(),
      };
    };

    const verifyStage = async (stage: string): Promise<void> => {
      await resyncDevices(world);
      const scan = await scanWorldInvariants(world);
      violations.push(...scan.violations);
      finalPerDevice = countByDevice(scan.snapshots);
      const expectedIds = expectedLedgerIdSets();
      for (const device of world.devices.values()) {
        const sets = visibleIdSets(device);
        if (
          canonicalJson(sets.posts) !== canonicalJson(expectedIds.posts) ||
          sets.rawPosts !== expectedIds.posts.length
        ) {
          violations.push({
            invariant: `post-id-drift@${stage}`,
            device: device.id,
            detail: `visible post ids (${sets.rawPosts} raw / ${sets.posts.length} unique) != expected ${expectedIds.posts.length} (duplicate or loss)`,
          });
        }
        if (
          canonicalJson(sets.replies) !== canonicalJson(expectedIds.replies) ||
          sets.rawReplies !== expectedIds.replies.length
        ) {
          violations.push({
            invariant: `reply-id-drift@${stage}`,
            device: device.id,
            detail: `visible reply ids (${sets.rawReplies} raw / ${sets.replies.length} unique) != expected ${expectedIds.replies.length} (duplicate or loss)`,
          });
        }
        if (
          canonicalJson(sets.likes) !== canonicalJson(expectedIds.likes) ||
          sets.rawLikes !== expectedIds.likes.length
        ) {
          violations.push({
            invariant: `like-id-drift@${stage}`,
            device: device.id,
            detail: `visible like ids (${sets.rawLikes} raw / ${sets.likes.length} unique) != expected ${expectedIds.likes.length} (duplicate or loss)`,
          });
        }
      }
      // Current-generation raw post/reply records must never carry a
      // placeholder again (like markers are not display content).
      for (const record of world.network.allGenerationRecords('current')) {
        if (record.kind !== 'post' && record.kind !== 'reply') continue;
        if (
          containsPlaceholderLeak(record.name) ||
          containsPlaceholderLeak(record.handle)
        ) {
          violations.push({
            invariant: `placeholder-in-current-record@${stage}`,
            detail: `${record.kind} "${record.message.slice(0, 32)}" (${record.name} / ${record.handle})`,
          });
        }
      }
      violations.push(
        ...(await verifyProfileDisplays(world, profileContext, expectations, {
          stage,
        })),
      );
    };

    await verifyStage('cycle-0-migration');

    const setDeviceVersion = async (deviceId: string, version: VersionTag): Promise<void> => {
      const device = world.device(deviceId);
      if (device.version === version) return;
      device.version = version;
      device.restart();
      await device.client.connect();
    };

    const CHURN_DEVICES = ['A1', 'B2', 'C1'] as const;
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      let phaseLabel = 'baseline-v42';
      if (cycle === 2) {
        phaseLabel = 'rollback-v41';
        for (const id of CHURN_DEVICES) await setDeviceVersion(id, 'v4.1');
      } else if (cycle === 3) {
        phaseLabel = 'rollback-v40';
        for (const id of CHURN_DEVICES) await setDeviceVersion(id, 'v4.0');
      } else if (cycle === 4) {
        phaseLabel = 'upgrade-v42';
        for (const id of CHURN_DEVICES) await setDeviceVersion(id, 'v4.2');
      }
      await applyProfileCycle(cycle);

      // New post + new comment signed with the latest profile display.
      const postUser = allUsers[(cycle - 1) % allUsers.length] as UserId;
      const replyUser = allUsers[cycle % allUsers.length] as UserId;
      world.setNow(nowMs + cycle * 60_000 + 500);
      const postWriter = pickWritableDeviceForUser(world, postUser);
      const replyWriter = pickWritableDeviceForUser(world, replyUser);
      if (postWriter === null || replyWriter === null) {
        violations.push({
          invariant: 'churn-writer-missing',
          detail: `missing writer for post ${postUser} / reply ${replyUser}`,
        });
        continue;
      }
      const newPost = await publishPostAs(
        world,
        postWriter.id,
        `profile churn: ${postUser} new post cycle ${cycle}`,
        { createdAt: world.now(), label: `${postUser}-new-post-c${cycle}` },
      );
      const expPost = expectations.get(USERS[postUser].authorId);
      if (
        expPost !== undefined &&
        (newPost.name !== expPost.display.name ||
          newPost.handle !== expPost.display.handle)
      ) {
        violations.push({
          invariant: `new-post-not-latest@${phaseLabel}`,
          detail: `${postUser} new post signed "${newPost.name}" ${newPost.handle}, expected "${expPost.display.name}" ${expPost.display.handle}`,
        });
      }
      world.setNow(world.now() + 500);
      const newReply = await publishReplyAs(
        world,
        replyWriter.id,
        newPost,
        `profile churn: ${replyUser} new comment cycle ${cycle}`,
        { createdAt: world.now(), label: `${replyUser}-new-comment-c${cycle}` },
      );
      const expReply = expectations.get(USERS[replyUser].authorId);
      if (
        expReply !== undefined &&
        (newReply.name !== expReply.display.name ||
          newReply.handle !== expReply.display.handle)
      ) {
        violations.push({
          invariant: `new-comment-not-latest@${phaseLabel}`,
          detail: `${replyUser} new comment signed "${newReply.name}" ${newReply.handle}, expected "${expReply.display.name}" ${expReply.display.handle}`,
        });
      }
      // Re-sign every own post/comment with the latest display again.
      for (const user of allUsers) await reSignAllOwnedBy(world, user);
      await verifyStage(`cycle-${cycle}-${phaseLabel}`);
    }

    const finalExpected = expectedLedgerIdSets();
    findings.push(
      `profile updates=${profileUpdates}, posts=${finalExpected.posts.length}, replies=${finalExpected.replies.length}, likes=${finalExpected.likes.length}, per-device=${JSON.stringify(finalPerDevice)}`,
    );
    return makeResult('profile-churn-version-rollback', violations, findings, [], {
      profileUpdates,
      cycles: 6,
      postIds: finalExpected.posts.length,
      replyIds: finalExpected.replies.length,
      likeIds: finalExpected.likes.length,
      nullContractTolerated: true,
      perDevice: finalPerDevice,
    });
  } finally {
    for (const client of profileContext.clients.values()) client.disconnect();
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Gap probes (honest forward-compat / migration audits)                     */
/* ------------------------------------------------------------------------ */

/**
 * REGRESSION MONITOR (rollback forward-compat): a future chunk envelope with
 * `schema_version: 2` and an unknown top-level record field must stay readable
 * by older clients (v4.0 / v4.1 / v4.2) instead of being rejected as `invalid`
 * and hiding every record in the chunk. Corrupt envelopes stay fail-closed.
 * The verdict uses structural values (`kind`, record counts) only.
 */
export async function probeFutureSchemaVersion(): Promise<GapFinding> {
  const nowMs = Date.UTC(2026, 11, 26, 18, 0, 0);
  const day = utcDayLabel(nowMs);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world, {
      A1: { version: 'v4.2' },
      B1: { version: 'v4.1' },
      C1: { version: 'v4.0' },
    });
    const a1 = world.device('A1');
    const record = a1.signRecord({
      kind: 'post',
      created_at: nowMs,
      name: USERS.A.latestName,
      handle: USERS.A.latestHandle,
      message: 'future schema v2 post',
      parent: null,
      reply_to_copy: null,
    });
    const label = initialChunkLabel(day);
    const futureState = { schema_version: 2, records: [record] };
    // Real EB2 brotli-compressed chunk carrying `schema_version: 2` in the
    // decompressed block envelope (not plain JSON): the network serves these
    // exact stored bytes, and every app version must decode + read them.
    const futureBlocks = buildEb2Blocks([record], 2);
    const futureBytes = serializeEb2Blocks(futureBlocks);
    world.network.seedBoard('current', day, [label]);
    world.network.seedChunkBlocks('current', label, futureBlocks);
    const parsed = parseFreenetTimelineStateDetailed(
      Uint8Array.from(encodeJson(futureState)),
    );
    // The host-side read decoder path (Rust `freenet_timeline_state_decode`
    // mirror) must accept the compressed block's forward schema too.
    const decodedText = decodeEb2StateToJsonText(futureBytes);
    const decodedParse =
      decodedText === null
        ? { kind: 'invalid' as const, count: 0 }
        : {
            kind: parseFreenetTimelineStateDetailed(
              Array.from(textEncoder.encode(decodedText)),
            ).kind,
            count: parseFreenetTimelineStateDetailed(
              Array.from(textEncoder.encode(decodedText)),
            ).state.records.length,
          };
    const versions = ['C1', 'B1', 'A1'] as const;
    const readKinds: Record<string, string> = {};
    const visibleCounts: Record<string, number> = {};
    for (const deviceId of versions) {
      const device = world.device(deviceId);
      await device.client.connect();
      const read = await device.pull();
      readKinds[deviceId] = read.kind;
      visibleCounts[deviceId] = read.records.filter(
        (item) => item.id === record.id,
      ).length;
    }
    const recordLevelUnknown = parseFreenetTimelineRecord({
      ...record,
      future_edited_at: 12345,
    });
    const parseOk = parsed.kind === 'ok' && parsed.state.records.length === 1;
    const eb2ReadOk = decodedParse.kind === 'ok' && decodedParse.count === 1;
    const allVersionsRead = versions.every(
      (deviceId) =>
        readKinds[deviceId] === 'ok' && visibleCounts[deviceId] === 1,
    );
    const unknownFieldAccepted = recordLevelUnknown !== null;
    const regressed =
      !parseOk || !eb2ReadOk || !allVersionsRead || !unknownFieldAccepted;
    return {
      id: 'future-schema-version-rejected',
      title:
        'Rollback forward-compat monitor: future chunk schema_version (2) and unknown record fields stay readable by v4.0/v4.1/v4.2 clients',
      severity: regressed ? 'high' : 'info',
      detected: regressed,
      evidence: `block schema_version=2 real EB2 brotli bytes=${futureBytes.length}B, host read decode kind=${decodedParse.kind} records=${decodedParse.count}; parse kind=${parsed.kind}, parsed records=${parsed.state.records.length}; read kinds=${JSON.stringify(readKinds)}, visible record counts=${JSON.stringify(visibleCounts)}; unknown top-level record field=${unknownFieldAccepted ? 'accepted' : 'rejected'}`,
      observed: {
        eb2Compressed: true,
        blockSchemaVersion: 2,
        storedBytes: futureBytes.length,
        eb2ReadKind: decodedParse.kind,
        eb2ReadRecords: decodedParse.count,
        parseKind: parsed.kind,
        parsedRecords: parsed.state.records.length,
        readKinds,
        visibleCounts,
        unknownFieldAccepted,
      },
    };
  } finally {
    world.dispose();
  }
}

/**
 * REGRESSION MONITOR (old-id retired records across a multi-device upgrade):
 * each author's device re-signs its own old-id records; a reply whose parent
 * is another author's old-id record stays unmarked/retrying until that parent
 * author's device migrates, then resolves its parent by content match. Kasou
 * twin blocks collapse to ONE v4 record and no author's post/comment is lost.
 * Verdict is structural (counts + parent link), never string-based.
 */
export async function probeOldGenerationOtherAuthorTrap(): Promise<{
  gap: GapFinding;
  details: Record<string, unknown>;
}> {
  const nowMs = Date.UTC(2026, 11, 26, 19, 0, 0);
  const T = Date.UTC(2026, 11, 25, 11, 0, 0);
  const world = new InvariantWorld(nowMs);
  try {
    addStandardDevices(world);
    await connectAll(world);
    const signerA = personaSigner('A', 'old-id');
    const signerB = personaSigner('B', 'old-id');
    const signerC = personaSigner('C', 'old-id');

    // Kasou twin blocks: same author/created_at/message, different name/handle.
    const twinOld = signerA.signRecord({
      kind: 'post',
      created_at: T,
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
      message: 'kasou duplicate proof',
      parent: null,
      reply_to_copy: null,
    });
    const twinNew = signerA.signRecord({
      kind: 'post',
      created_at: T,
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: 'kasou duplicate proof',
      parent: null,
      reply_to_copy: null,
    });
    const bPostOld = signerB.signRecord({
      kind: 'post',
      created_at: T + 1000,
      name: USERS.B.initialName,
      handle: USERS.B.initialHandle,
      message: 'B: old-id post',
      parent: null,
      reply_to_copy: null,
    });
    const cReplyOnB = signerC.signRecord({
      kind: 'reply',
      created_at: T + 2000,
      name: USERS.C.initialName,
      handle: USERS.C.initialHandle,
      message: 'C: old-id reply on B post',
      parent: bPostOld.id,
      reply_to_copy: {
        id: bPostOld.id,
        author: bPostOld.author,
        name: bPostOld.name,
        handle: bPostOld.handle,
        message: bPostOld.message,
        created_at: bPostOld.created_at,
      },
    });
    const retiredId = seedRetiredContract(world.network, 'gen-old-id', [
      twinOld,
      twinNew,
      bPostOld,
      cReplyOnB,
    ]);

    const singlePass = await runRetiredMigration(world, 'A2', [retiredId]);
    const afterSingle = await world.device('A2').pull();
    const singleLostOther = singlePass.lostOtherAuthors;

    // C migrates BEFORE B's device carried B's old-id post: the parent's new
    // v4 id is not in the current contract yet, so C's reply must stay
    // unresolved and the retired contract stays unmarked (retry, not loss).
    const rCEarly = await runRetiredMigration(world, 'C1', [retiredId]);
    const cEarlyReplyCount = world.network
      .allGenerationRecords('current')
      .filter((record) => record.message === 'C: old-id reply on B post').length;

    // Now every user's device migrates (the realistic multi-device upgrade).
    const rB = await runRetiredMigration(world, 'B2', [retiredId]);
    const rC = await runRetiredMigration(world, 'C1', [retiredId]);
    await resyncDevices(world);

    // Inspect what actually reached current contracts.
    const currentRecords = world.network.allGenerationRecords('current');
    const visiblePostsByMessage = new Map<string, number>();
    for (const record of currentRecords) {
      if (record.kind === 'post' || record.kind === 'reply') {
        visiblePostsByMessage.set(
          record.message,
          (visiblePostsByMessage.get(record.message) ?? 0) + 1,
        );
      }
    }
    const twinCount = visiblePostsByMessage.get('kasou duplicate proof') ?? 0;
    const bPostCount = visiblePostsByMessage.get('B: old-id post') ?? 0;
    const cReplyCount = visiblePostsByMessage.get('C: old-id reply on B post') ?? 0;
    const bPostRecord = currentRecords.find(
      (record) => record.kind === 'post' && record.message === 'B: old-id post',
    );
    const cReplyRecord = currentRecords.find(
      (record) => record.kind === 'reply' && record.message === 'C: old-id reply on B post',
    );
    const cReplyParentOk =
      bPostRecord !== undefined &&
      cReplyRecord !== undefined &&
      cReplyRecord.parent === bPostRecord.id &&
      cReplyRecord.reply_to_copy?.id === bPostRecord.id;
    const detected =
      twinCount !== 1 ||
      bPostCount !== 1 ||
      cReplyCount !== 1 ||
      !cReplyParentOk ||
      cEarlyReplyCount !== 0 ||
      rCEarly.failed === 0 ||
      rCEarly.contractsDone !== 0;

    const evidence = [
      `single-device A2 migration: lostOtherAuthors=${singleLostOther}, recordsRead=${singlePass.recordsRead} (other authors cannot be re-signed without their keys)`,
      `C1 before B migrated: early reply=${cEarlyReplyCount} (expected 0), failed=${rCEarly.failed}, contractsDone=${rCEarly.contractsDone} (expected unmarked retry)`,
      `after all users migrated: A twins=${twinCount} (expected 1), B post=${bPostCount} (expected 1), C reply=${cReplyCount} (expected 1), C reply parent link ok=${cReplyParentOk}`,
      `B2 migration: reSigned=${rB.reSigned}, lostOtherAuthors=${rB.lostOtherAuthors}, failed=${rB.failed}`,
      `C1 migration: reSigned=${rC.reSigned}, lostOtherAuthors=${rC.lostOtherAuthors}, failed=${rC.failed}, contractsDone=${rC.contractsDone}`,
      `after single pass visible records=${afterSingle.records.length}`,
    ].join('; ');
    return {
      gap: {
        id: 'old-id-other-author-loss',
        title:
          'Old-id retired records multi-device migration: kasou twins collapse to one and every author\'s posts/comments (including replies on other authors\' old-id parents) are recovered after each device migrates',
        severity: detected ? 'high' : 'info',
        detected,
        evidence,
        observed: {
          twinCount,
          bPostCount,
          cReplyCount,
          cReplyParentOk,
          cEarlyReplyCount,
          cEarlyFailed: rCEarly.failed,
          cEarlyContractsDone: rCEarly.contractsDone,
          singleLostOther,
          bReSigned: rB.reSigned,
          bFailed: rB.failed,
          cReSigned: rC.reSigned,
          cFailed: rC.failed,
          cContractsDone: rC.contractsDone,
        },
      },
      details: {
        twinCount,
        bPostCount,
        cReplyCount,
        cReplyParentOk,
        cEarlyReplyCount,
        cEarlyFailed: rCEarly.failed,
        cEarlyContractsDone: rCEarly.contractsDone,
        singleLostOther,
        bReSigned: rB.reSigned,
        bFailed: rB.failed,
        cReSigned: rC.reSigned,
        cFailed: rC.failed,
        cContractsDone: rC.contractsDone,
      },
    };
  } finally {
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Chaos / fuzz scan (randomized seeds, shuffled order, partitions)          */
/* ------------------------------------------------------------------------ */

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  if (list.length === 0) throw new Error('pick from empty list');
  const index = Math.floor(rng() * list.length) % list.length;
  return list[index] as T;
}

export async function runChaosScan(
  seed: number,
  options: { steps?: number } = {},
): Promise<ScenarioResult> {
  const steps = options.steps ?? 60;
  const rng = mulberry32(seed);
  const nowMs = Date.UTC(2026, 11, 26, 8, 0, 0);

  // Determine a cap that fits exactly one (largest) record.
  const sizingWorld = new InvariantWorld(nowMs);
  const probe = sizingWorld.addDevice({ id: 'probe', user: 'A' });
  const cap = estimateSingleRecordBytes(probe, {
    messageLen: 70,
    extra: { client_ver: 5, future_flag: true, seed: 987654321 },
  }) + 100;
  sizingWorld.dispose();

  const world = new InvariantWorld(nowMs, cap);
  const violations: Violation[] = [];
  const findings: string[] = [];
  let messageCounter = 0;
  let coldCounter = 0;
  const profileNetwork = new MockProfileNetwork();
  const profileContext: ProfileVerificationContext = {
    network: profileNetwork,
    clients: new Map(),
    caches: new Map(),
  };
  const expectedProfiles = new Map<string, ExpectedProfileTarget>();
  try {
    addStandardDevices(world);
    await connectAll(world);
    const ids = world.deviceIds();
    const allUsers: readonly UserId[] = ['A', 'B', 'C'];
    let profileVersionCounter = 0;
    for (const user of allUsers) {
      profileNetwork.registerAuthor(USERS[user].authorId);
    }
    // Bootstrap real (non-placeholder) profiles for every user before any
    // chaos write, so no step can ever emit a legacy placeholder.
    for (const user of allUsers) {
      profileVersionCounter += 1;
      const persona = USERS[user];
      const profile = makeMockProfile(
        user,
        profileVersionCounter,
        persona.latestName,
        persona.latestHandle,
        world.now() + profileVersionCounter,
      );
      const bootstrapDeviceId = world.device(
        STANDARD_DEVICE_IDS.find((id) => world.device(id).user === user) ?? 'A1',
      ).id;
      const client = ensureProfileClient(profileContext, bootstrapDeviceId);
      const published = await profileNetwork.publishProfile(
        client,
        persona.authorId,
        profile,
      );
      if (!published) {
        violations.push({
          invariant: 'chaos-profile-bootstrap-failed',
          detail: `${user} bootstrap profile was not accepted`,
        });
      }
      expectedProfiles.set(persona.authorId, {
        version: profile.version,
        display: profileDisplayFrom(profile),
        avatar: profile.avatar ?? '',
      });
      world.setDisplayForUser(user, {
        name: persona.latestName,
        handle: persona.latestHandle,
      });
    }

    const nextMessage = (prefix: string): string => {
      messageCounter += 1;
      return `${prefix} #${messageCounter} (${seed})`;
    };

    const verifyProfilesAndPlaceholders = async (stage: string): Promise<Violation[]> => {
      const out = await verifyProfileDisplays(world, profileContext, expectedProfiles, {
        stage,
      });
      for (const record of world.network.allGenerationRecords('current')) {
        if (record.kind !== 'post' && record.kind !== 'reply') continue;
        if (
          containsPlaceholderLeak(record.name) ||
          containsPlaceholderLeak(record.handle)
        ) {
          out.push({
            invariant: `chaos-placeholder-in-current-record@${stage}`,
            detail: `${record.kind} "${record.message.slice(0, 32)}" (${record.name} / ${record.handle})`,
          });
        }
      }
      return out;
    };

    for (let step = 0; step < steps; step += 1) {
      world.setNow(world.now() + Math.floor(rng() * 40));
      const roll = rng();
      const deviceId = pick(rng, ids);
      const device = world.device(deviceId);

      try {
        if (roll < 0.2) {
          // Write post (possibly from an offline device → queued).
          await publishPostAs(world, deviceId, nextMessage(`${deviceId} post`), {
            createdAt: world.now(),
            ...(device.version === 'v4.2'
              ? { extra: { client_ver: 5, future_flag: true, seed } }
              : device.version === 'v4.1'
                ? { extra: { client_ver: 4.1 } }
                : {}),
          });
        } else if (roll < 0.44) {
          // Reply to a random existing non-deleted entry (post or reply).
          const active = world.ledger.activeEntries().filter(([key]) =>
            world.ledger.recordsByEntryKey.has(key),
          );
          if (active.length > 0) {
            const [parentKey] = pick(rng, active);
            const parentRecord = world.ledger.recordsByEntryKey.get(parentKey);
            if (parentRecord !== undefined) {
              await publishReplyAs(world, deviceId, parentRecord, nextMessage(`${deviceId} reply`), {
                createdAt: world.now(),
                ...(device.version === 'v4.2'
                  ? { extra: { client_ver: 5, future_flag: true, seed } }
                  : {}),
              });
            }
          }
        } else if (roll < 0.55) {
          // Like a random existing entry.
          const active = world.ledger.activeEntries().filter(([key]) =>
            world.ledger.recordsByEntryKey.has(key),
          );
          if (active.length > 0) {
            const [targetKey] = pick(rng, active);
            const target = world.ledger.recordsByEntryKey.get(targetKey);
            if (target !== undefined) {
              await publishLikeAs(world, deviceId, target, world.now());
            }
          }
        } else if (roll < 0.58) {
          // Mock profile churn: random name/UID/avatar update for A/B/C through
          // the real FreenetProfileClient, then re-sign own records when a v4.2
          // writer exists (preserves future `extra` keys).
          const user = pick(rng, allUsers);
          const persona = USERS[user];
          profileVersionCounter += 1;
          const baseName = pick(rng, [
            persona.latestName,
            `${persona.latestName} Kei`,
            `Prof ${persona.latestName}`,
            `${persona.latestName} JP`,
          ]);
          const nextName = `${baseName} ${profileVersionCounter}`;
          const nextHandle = `@${persona.latestHandle.replace(/^@/, '')}_u${profileVersionCounter}`;
          const profile = makeMockProfile(
            user,
            profileVersionCounter,
            nextName,
            nextHandle,
            world.now() + profileVersionCounter,
          );
          const writer = pickWritableDeviceForUser(world, user);
          if (writer !== null) {
            const client = ensureProfileClient(profileContext, writer.id);
            const published = await profileNetwork.publishProfile(
              client,
              persona.authorId,
              profile,
            );
            if (!published) {
              throw new Error(`profile publish rejected for ${user} v${profile.version}`);
            }
            expectedProfiles.set(persona.authorId, {
              version: profile.version,
              display: profileDisplayFrom(profile),
              avatar: profile.avatar ?? '',
            });
            world.setDisplayForUser(user, {
              name: nextName,
              handle: nextHandle,
            });
            world.logOp(`profile ${deviceId} ${user} v${profile.version}`);
          }
          // Rename/re-sign only through the user's current v4.2 device: an
          // older version cannot know future `extra` keys (its write profile
          // strips them), which would look like extra loss for reasons
          // unrelated to the invariants this scan guards.
          const hasCurrentDevice = [...world.devices.values()].some(
            (d) => d.user === user && d.version === 'v4.2' && d.canWrite(),
          );
          if (hasCurrentDevice) {
            await reSignAllOwnedBy(world, user);
          }
        } else if (roll < 0.64) {
          // Delete: own record, or owner A deleting C's record.
          const active = world.ledger.activeEntries().filter(([key]) =>
            world.ledger.recordsByEntryKey.has(key),
          );
          if (active.length > 0) {
            const [targetKey] = pick(rng, active);
            const target = world.ledger.recordsByEntryKey.get(targetKey);
            if (target !== undefined) {
              const canDelete =
                target.author === device.identity.authorId ||
                (device.user === 'A' && target.author === USERS.C.authorId);
              if (canDelete) {
                await publishDeleteAs(world, deviceId, target, {
                  createdAt: world.now(),
                });
              }
            }
          }
        } else if (roll < 0.71) {
          // Partition toggling: offline ↔ online (queued records flush on return).
          if (device.online) {
            device.online = false;
            world.logOp(`offline ${deviceId}`);
          } else {
            device.online = true;
            world.logOp(`online ${deviceId}`);
            await device.resync();
          }
        } else if (roll < 0.80) {
          // Refresh a random online device (delivery order shuffle effect).
          const onlineIds = ids.filter((id) => {
            const d = world.device(id);
            return d.online && d.ringReady;
          });
          if (onlineIds.length > 0) {
            await world.device(pick(rng, onlineIds)).resync();
          }
        } else if (roll < 0.85) {
          // Version升降: downgrade/upgrade a device among v4.0/v4.1/v4.2*/
          // v4.2 and restart it on the new version.
          const nextVersion = pick(rng, ['v4.0', 'v4.1', 'v4.2'] as const);
          if (device.client.pendingPublishCount > 0) {
            if (device.online) await device.resync();
            world.logOp(`skip-version-with-pending ${deviceId}`);
          } else if (device.version !== nextVersion) {
            device.version = nextVersion;
            device.restart();
            await device.client.connect();
            await device.resync();
            world.logOp(`version ${deviceId} -> ${nextVersion}`);
          }
        } else if (roll < 0.889) {
          // Cold-cache join: a brand-new device (empty memory/KV/localStorage)
          // joins mid-run with a random version and pulls the whole window.
          const user = pick(rng, allUsers);
          const coldVersion = pick(rng, ['v4.0', 'v4.1', 'v4.2'] as const);
          const coldId = `cold-${seed}-${coldCounter}`;
          coldCounter += 1;
          const cold = world.addDevice({ id: coldId, user, version: coldVersion });
          if (cold.kv.map.size !== 0) {
            throw new Error(`cold device ${coldId} KV is not empty`);
          }
          const expected = expectedProfiles.get(USERS[user].authorId);
          if (expected !== undefined) {
            cold.display = {
              name: expected.display.name,
              handle: expected.display.handle,
            };
          }
          ids.push(coldId);
          ensureProfileClient(profileContext, coldId);
          await cold.client.connect();
          await cold.resync();
          world.logOp(`cold-join ${coldId} ${user} ${coldVersion}`);
        } else if (roll < 0.94) {
          // Concurrent batch: two devices post at the same instant.
          const secondId = pick(rng, ids);
          const writes: Array<Promise<FreenetTimelineRecord>> = [];
          for (const id of new Set([deviceId, secondId])) {
            writes.push(
              publishPostAs(world, id, nextMessage(`${id} concurrent`), {
                createdAt: world.now(),
              }),
            );
          }
          await Promise.all(writes);
        } else {
          // Restart a device (fresh client memory) and reconnect. A device
          // with still-queued records flushes first: in the real app the
          // outbox is persisted (localStorage/SQLite), in this in-memory
          // harness the pending mirror lives in the client instance.
          if (device.client.pendingPublishCount > 0) {
            if (device.online) await device.resync();
            world.logOp(`skip-restart-with-pending ${deviceId}`);
          } else {
            device.restart();
            await device.client.connect();
            await device.resync();
          }
        }
      } catch (error) {
        violations.push({
          invariant: 'chaos-operation-threw',
          device: deviceId,
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      if (step > 0 && step % 12 === 0) {
        // Periodically bring all devices online and reconcile.
        for (const d of world.devices.values()) {
          if (!d.online) {
            d.online = true;
            await d.resync();
          }
        }
        await resyncDevices(world);
        const midScan = await scanWorldInvariants(world, { checkExtra: true });
        violations.push(...midScan.violations);
        violations.push(...(await verifyProfilesAndPlaceholders(`mid-${step}`)));
        if (midScan.violations.length > 0) {
          break;
        }
      }
    }

    // Final convergence: all devices online, reconcile, full invariant scan.
    for (const d of world.devices.values()) {
      d.online = true;
      d.ringReady = true;
      if (d.client.pendingPublishCount > 0) await d.resync();
    }
    await resyncDevices(world);
    const finalScan = await scanWorldInvariants(world, { checkExtra: true });
    violations.push(...finalScan.violations);
    violations.push(...(await verifyProfilesAndPlaceholders('final')));
    findings.push(
      `seed=${seed} steps=${steps} entries=${world.ledger.entries.size} deleted=${world.ledger.deleted.size} likes=${world.ledger.likes.size} profiles=${profileVersionCounter} devices=${ids.length}`,
    );
    return makeResult(
      `chaos-seed-${seed}`,
      violations,
      findings,
      [],
      {
        seed,
        steps,
        perDevice: countByDevice(finalScan.snapshots),
        reproduction: `bun run --cwd=apps/web verify:freenet-invariants --chaos-only --seed ${seed} --seeds 1 --steps ${steps}`,
        opLog: violations.length > 0 ? world.opLog.slice(-60) : undefined,
      },
    );
  } finally {
    for (const client of profileContext.clients.values()) client.disconnect();
    world.dispose();
  }
}

/* ------------------------------------------------------------------------ */
/* Aggregate runner                                                          */
/* ------------------------------------------------------------------------ */

export interface RunOptions {
  seeds?: number;
  seedStart?: number;
  steps?: number;
  chaosOnly?: boolean;
}

export interface ScanReport {
  generatedAt: string;
  scenarios: ScenarioResult[];
  chaos: ScenarioResult[];
  gaps: GapFinding[];
  totalViolations: number;
  gapsDetected: number;
  /** True when all invariant scenarios + chaos have zero violations. */
  ok: boolean;
}

export async function runAllScenarios(
  options: RunOptions = {},
): Promise<ScanReport> {
  const scenarios: ScenarioResult[] = [];
  if (options.chaosOnly !== true) {
    scenarios.push(await scenarioCoreMultiUser());
    scenarios.push(await scenarioConcurrentChunkRollover());
    scenarios.push(await scenarioRealTenMiBCapRollover());
    scenarios.push(await scenarioOfflineUtcBoundaryAndFreshDevice());
    scenarios.push(await scenarioDeleteAndNoResurrection());
    scenarios.push(await scenarioPurgeAndMarkerMigration());
    scenarios.push(await scenarioLikesUniqueness());
    scenarios.push(await scenarioRetiredMigrationValidV4());
    scenarios.push(await scenarioUpgradeMixedVersions());
    scenarios.push(await scenarioRollbackResilience());
    scenarios.push(await scenarioColdCacheFreshFetchBudget());
    scenarios.push(await scenarioProfileChurnAndVersionRollback());
  }

  // Honest gap probes (reported separately; they demonstrate known limits of
  // the current implementation without hiding them).
  const gaps: GapFinding[] = [];
  gaps.push(await probeFutureSchemaVersion());
  const trap = await probeOldGenerationOtherAuthorTrap();
  gaps.push(trap.gap);

  const seeds = options.seeds ?? 5;
  const seedStart = options.seedStart ?? 1;
  const steps = options.steps ?? 60;
  const chaos: ScenarioResult[] = [];
  for (let i = 0; i < seeds; i += 1) {
    chaos.push(await runChaosScan(seedStart + i, { steps }));
  }

  const allResults = [...scenarios, ...chaos];
  const totalViolations = allResults.reduce(
    (sum, result) => sum + result.violations.length,
    0,
  );
  const gapsDetected = gaps.filter((gap) => gap.detected).length;
  return {
    generatedAt: new Date().toISOString(),
    scenarios,
    chaos,
    gaps,
    totalViolations,
    gapsDetected,
    ok: totalViolations === 0,
  };
}

/* ------------------------------------------------------------------------ */
/* CLI                                                                       */
/* ------------------------------------------------------------------------ */

interface CliOptions {
  seeds: number;
  seedStart: number;
  steps: number;
  json: boolean;
  chaosOnly: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    seeds: 5,
    seedStart: 1,
    steps: 60,
    json: false,
    chaosOnly: false,
  };
  const requireNumber = (
    flag: string,
    raw: string | undefined,
    constraints: { min?: number; integer?: boolean } = {},
  ): number => {
    if (raw === undefined || raw.trim() === '') {
      throw new Error(`${flag} requires a numeric value`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new Error(`${flag} value must be a finite number (got "${raw}")`);
    }
    if (constraints.integer === true && !Number.isInteger(value)) {
      throw new Error(`${flag} value must be an integer (got "${raw}")`);
    }
    if (constraints.min !== undefined && value < constraints.min) {
      throw new Error(`${flag} value must be >= ${constraints.min} (got "${raw}")`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--json') options.json = true;
    else if (arg === '--chaos-only') options.chaosOnly = true;
    else if (arg === '--seeds') {
      options.seeds = requireNumber('--seeds', argv[i + 1], {
        min: 1,
        integer: true,
      });
      i += 1;
    } else if (arg === '--seed') {
      options.seedStart = requireNumber('--seed', argv[i + 1], {
        min: 0,
        integer: true,
      });
      i += 1;
    } else if (arg === '--steps') {
      options.steps = requireNumber('--steps', argv[i + 1], {
        min: 1,
        integer: true,
      });
      i += 1;
    } else {
      throw new Error(`unknown option or positional argument: ${arg}`);
    }
  }
  return options;
}

function printHumanReport(report: ScanReport): void {
  console.log('');
  console.log('=== Entei Freenet multi-device invariants scan ===');
  console.log(`generated: ${report.generatedAt}`);
  for (const result of report.scenarios) {
    const status = result.ok ? 'PASS' : 'FAIL';
    console.log(
      `[${status}] ${result.name}${result.findings.length > 0 ? ` — ${result.findings.join(' | ')}` : ''}`,
    );
    for (const violation of result.violations) {
      console.log(
        `  ✗ [${violation.invariant}]${violation.device ? ` ${violation.device}:` : ''} ${violation.detail}`,
      );
    }
  }
  const chaosPass = report.chaos.filter((result) => result.ok).length;
  console.log(
    `[${chaosPass === report.chaos.length ? 'PASS' : 'FAIL'}] chaos seeds: ${chaosPass}/${report.chaos.length}`,
  );
  for (const result of report.chaos) {
    if (!result.ok) {
      const seed = (result.details as { seed?: number } | undefined)?.seed;
      const reproduction = (result.details as { reproduction?: string } | undefined)
        ?.reproduction;
      console.log(`  ✗ ${result.name} (seed=${seed}) — reproduce: ${reproduction}`);
      for (const violation of result.violations.slice(0, 12)) {
        console.log(
          `    [${violation.invariant}]${violation.device ? ` ${violation.device}:` : ''} ${violation.detail}`,
        );
      }
    }
  }
  console.log('');
  console.log('Known gaps / traps detected (real current-code behavior):');
  for (const gap of report.gaps) {
    const mark = gap.detected ? '⚠ DETECTED' : 'ok';
    console.log(`  [${gap.severity.toUpperCase()}] ${mark} ${gap.id}: ${gap.title}`);
    console.log(`    evidence: ${gap.evidence}`);
  }
  console.log('');
  console.log(
    `TOTAL: scenarios=${report.scenarios.length} chaos=${report.chaos.length} violations=${report.totalViolations} gapsDetected=${report.gapsDetected}`,
  );
  console.log(report.ok ? 'INVARIANTS: PASS' : 'INVARIANTS: FAIL');
  const strictFail = !report.ok || report.gapsDetected > 0;
  if (strictFail) {
    const reasons: string[] = [];
    if (!report.ok) reasons.push(`${report.totalViolations} invariant violation(s)`);
    if (report.gapsDetected > 0) {
      reasons.push(`${report.gapsDetected} known gap(s) detected`);
    }
    console.log(`RESULT: FAIL (${reasons.join('; ')})`);
  } else {
    console.log('RESULT: PASS');
  }
  console.log('');
}

export async function main(argv: readonly string[]): Promise<number> {
  const options = parseCliArgs(argv);
  const report = await runAllScenarios({
    seeds: options.seeds,
    seedStart: options.seedStart,
    steps: options.steps,
    chaosOnly: options.chaosOnly,
  });
  const strictFail = !report.ok || report.gapsDetected > 0;
  if (options.json) {
    console.log(JSON.stringify({ strictFail, ...report }, null, 2));
  } else {
    printHumanReport(report);
  }
  if (strictFail) {
    // Emit seeds + reproduction steps for every failing chaos case.
    if (!options.json) {
      for (const result of report.chaos) {
        if (result.ok) continue;
        const seed = (result.details as { seed?: number } | undefined)?.seed;
        const reproduction = (
          result.details as { reproduction?: string } | undefined
        )?.reproduction;
        console.error(`FAIL seed=${seed} reproduction=${reproduction}`);
      }
    }
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  try {
    const code = await main(process.argv.slice(2));
    process.exit(code);
  } catch (error) {
    console.error(
      `verify-freenet-invariants: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}
