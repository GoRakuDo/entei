/**
 * Freenet identity backup — the web half of
 * `crates/entei-freenet-identity-backup-contract`.
 * ---------------------------------------------------------------------------
 * One instance PER DISCORD USER ID: `parameters` is the normalized Discord id
 * (ASCII digits), so the instance id is `base58(BLAKE3(code_hash ‖ parameters))`.
 * That is the cross-device key: a Windows machine publishes its encrypted
 * `identity.json` under the signed-in Discord id, and an Android device that
 * signs in with the same Discord account fetches it and unlocks it with the
 * password — the same Freenet identity on both devices.
 *
 * ## State
 *
 * ```json
 * { "owner": "<base58 identity id>", "pubkey": "…", "sig": "…",
 *   "blob": "<base64: encrypted identity.json>", "version": 1,
 *   "updated_at": 1730000000000 }
 * ```
 *
 * The blob is the EXISTING on-disk `identity.json` (Argon2id + XChaCha20-Poly1305)
 * base64-encoded: the contract never sees the password or the seed.
 *
 * ## Who signs, who sends
 *
 * Same split as profile/handle: Rust signs and supplies the instance id + the
 * bundled WASM (`freenet_identity_backup_sign` /
 * `freenet_identity_backup_instance_id` / `freenet_identity_backup_contract_wasm`
 * / `freenet_identity_export_backup` / `freenet_identity_import_backup`), and
 * THIS layer speaks the node's WebSocket API and owns the flow decisions.
 * The contract enforces "first come, owner-only overwrite with a strictly newer
 * version", so the client only sends the signed state and reports what happened.
 * ---------------------------------------------------------------------------
 */

import {
  ContractContainer,
  ContractKey,
  ContractType,
  DeltaUpdate,
  DisconnectRequest,
  FreenetWsApi,
  GetRequest,
  PutRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  WasmContractV1,
  type ResponseHandler,
} from '@freenetorg/freenet-stdlib';
import { ContractCodeT } from '@freenetorg/freenet-stdlib/common';
import { RelatedContractsT } from '@freenetorg/freenet-stdlib/client-request';

import {
  FREENET_TIMELINE_CONNECT_TIMEOUT_MS,
  ensureFreenetNodeToken,
  freenetErrorReason,
  resolveFreenetTimelineWsUrl,
} from './freenet-timeline';
import { trace } from '@/features/trace/trace-logger';
import { decodeEb1StateBytes, isEb1State } from './freenet-eb1';
import {
  bindDiscordUserIdToAuthor,
  discordIdIsCanonical,
  DISCORD_ID_MAX_BYTES,
  hasLegacyUnboundDiscordUserId,
  readDiscordUserBinding,
  readDiscordUserId,
} from '@/features/onboarding/discord-user-id';
import {
  isLocalOnlyBackupBlocked,
  markLocalOnlyBackupBlocked,
} from '@/features/onboarding/identity-backup-policy';

/** Contract cap on the base64 blob (`MAX_BLOB_B64_BYTES`), in bytes. */
export const FREENET_IDENTITY_BACKUP_MAX_BLOB_B64_BYTES = 8 * 1024;

/** Re-exported so the backup module is the one place callers read the id rule. */
export { discordIdIsCanonical, DISCORD_ID_MAX_BYTES as FREENET_DISCORD_ID_MAX_BYTES };

/** One identity backup state exactly as the contract stores it. */
export interface FreenetIdentityBackupState {
  /** Base58 identity id of the owner. */
  owner: string;
  /** Hex `VerifyingKeySet::to_bytes()`. */
  pubkey: string;
  /** Hex `SignatureSet::to_bytes()` over the canonical backup payload. */
  sig: string;
  /** Base64 of the encrypted `identity.json` bytes. */
  blob: string;
  /** Monotonic revision: a replacement must strictly increase this. */
  version: number;
  /** Unix epoch milliseconds (client clock, display only). */
  updated_at: number;
}

const textDecoder = new TextDecoder();

function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Narrow one wire backup state; `null` when a field is missing or out of
 * bounds. Fail-closed, like the handle parser: a record the contract would
 * reject is dropped rather than trusted.
 */
export function parseFreenetIdentityBackupState(
  raw: unknown,
): FreenetIdentityBackupState | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const { owner, pubkey, sig, blob, version, updated_at } = record;
  if (typeof owner !== 'string' || owner.length === 0 || owner.length > 64) return null;
  if (typeof pubkey !== 'string' || !isLowerHex(pubkey) || pubkey.length > 128) return null;
  if (typeof sig !== 'string' || !isLowerHex(sig) || sig.length > 512) return null;
  if (
    typeof blob !== 'string' ||
    blob.length === 0 ||
    blob.length > FREENET_IDENTITY_BACKUP_MAX_BLOB_B64_BYTES ||
    blob.length % 4 !== 0 ||
    !BASE64_PATTERN.test(blob)
  ) {
    return null;
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  if (typeof updated_at !== 'number' || !Number.isFinite(updated_at)) return null;
  return { owner, pubkey, sig, blob, version, updated_at };
}

/**
 * Decode contract state bytes. Empty bytes and `null` both mean "no backup has
 * been published yet" — not an error.
 */
export function parseFreenetIdentityBackupStateBytes(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetIdentityBackupState | null {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0 || text === 'null') return null;
  try {
    return parseFreenetIdentityBackupState(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * The `author_id` (base58 identity id) recorded in an exported identity blob,
 * or `null` when the blob is not a readable identity file.
 *
 * Used before import to bind the blob to the signed `owner`: the header is the
 * AEAD's AAD (tampering breaks the password unlock anyway), so this is a cheap
 * second check that the backup we fetched belongs to the identity that owns it.
 */
export function identityBlobAuthorId(blob: string): string | null {
  try {
    const binary = atob(blob);
    const text = textDecoder.decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return typeof parsed.author_id === 'string' && parsed.author_id.length > 0
      ? parsed.author_id
      : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Publish flow (pure, injected ports)                                      */
/* ------------------------------------------------------------------------ */

export interface IdentityBackupFlowDeps {
  /** `freenet_identity_backup_instance_id` — Rust derives it from the WASM hash. */
  instanceIdFor: (discordId: string) => Promise<string | null>;
  /** This device's own identity id (`freenet_identity_status`). */
  ownOwnerId: () => Promise<string | null>;
  /** `freenet_identity_export_backup` — base64 of the encrypted identity.json. */
  exportBlob: () => Promise<string | null>;
  /**
   * `freenet_identity_backup_sign` — Rust signs. `expectedAuthorId` is the
   * owner resolved at flow start (NOT re-read before signing): an identity
   * switch mid-flow must make Rust refuse, not re-target.
   */
  signBackup: (
    discordId: string,
    blob: string,
    version: number,
    updatedAt: number,
    expectedAuthorId: string,
  ) => Promise<FreenetIdentityBackupState | null>;
  /** `freenet_identity_backup_contract_wasm` — the code a PUT carries. */
  contractWasm: () => Promise<number[] | null>;
  getState: (instanceId: string) => Promise<FreenetIdentityBackupState | null>;
  putInstance: (
    instanceId: string,
    wasm: number[],
    parameters: number[],
  ) => Promise<boolean>;
  publishState: (instanceId: string, state: FreenetIdentityBackupState) => Promise<boolean>;
  trace: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

export type IdentityBackupPublishOutcome =
  | { status: 'published'; owner: string; version: number }
  | { status: 'unchanged'; owner: string; version: number }
  | { status: 'foreign-owner'; owner: string }
  | { status: 'local-only' }
  | { status: 'failed'; reason: string };

export interface IdentityBackupPublishOptions {
  /** Caller-fixed owner id resolved at flow start (binding check). */
  expectedAuthorId?: string | null;
}

function discordBindingSnapshot(): string {
  return JSON.stringify({
    binding: readDiscordUserBinding(),
    legacy: hasLegacyUnboundDiscordUserId(),
  });
}

/**
 * Publish this device's encrypted identity under the Discord user id.
 *
 * Idempotent and fail-soft:
 * 1. read the contract FIRST. No state → first publish at version 1.
 * 2. a state held by ANOTHER identity → `foreign-owner` (never overwrite; the
 *    contract would refuse it anyway) and nothing is signed or sent.
 * 3. a state of OUR identity with the SAME blob → `unchanged` (back up once).
 *    Otherwise sign version = current + 1 and update.
 * 4. the instance is hosted (PUT with `null` initial state) only when the GET
 *    returned no state (a hosted-but-unpublished instance also reads as `null`,
 *    so the PUT is a harmless no-op re-validation in that case).
 */
export async function publishIdentityBackupWith(
  discordId: string,
  deps: IdentityBackupFlowDeps,
  options: IdentityBackupPublishOptions = {},
): Promise<IdentityBackupPublishOutcome> {
  if (!discordIdIsCanonical(discordId)) {
    deps.trace('freenet_identity_backup_skipped', { reason: 'non-canonical-discord-id' });
    return { status: 'failed', reason: 'non-canonical' };
  }
  // Freeze the 1:1 binding at call time. `discordId` is the argument; the
  // bound author (when present) is captured here and must still match after
  // every await — if the binding changes mid-flow, abort before any PUT/UPDATE.
  const initialSnapshot = discordBindingSnapshot();
  const initialBinding = readDiscordUserBinding();
  const legacyUnbound = initialBinding === null && hasLegacyUnboundDiscordUserId();
  const legacyDiscordId = legacyUnbound ? readDiscordUserId() : null;
  let boundAuthorId = initialBinding?.authorId ?? null;
  let baselineSnapshot = initialSnapshot;
  const bindingUnchanged = (): boolean => discordBindingSnapshot() === baselineSnapshot;
  const abortBinding = (instanceId?: string): IdentityBackupPublishOutcome => {
    deps.trace('freenet_identity_backup_binding_changed', {
      ...(instanceId !== undefined ? { instanceId } : {}),
    });
    return { status: 'failed', reason: 'binding-changed' };
  };
  if (initialBinding !== null && initialBinding.discordId !== discordId) {
    return abortBinding();
  }
  if (legacyUnbound && legacyDiscordId !== discordId) {
    return abortBinding();
  }
  if (
    typeof options.expectedAuthorId === 'string' &&
    options.expectedAuthorId.length > 0 &&
    boundAuthorId !== null &&
    options.expectedAuthorId !== boundAuthorId
  ) {
    return abortBinding();
  }
  if (isLocalOnlyBackupBlocked({ discordId })) {
    deps.trace('freenet_identity_backup_skipped', { reason: 'local-only' });
    return { status: 'local-only' };
  }
  const instanceId = await deps.instanceIdFor(discordId);
  if (!bindingUnchanged()) return abortBinding(instanceId ?? undefined);
  if (instanceId === null) return { status: 'failed', reason: 'no-contract' };
  const owner =
    typeof options.expectedAuthorId === 'string' && options.expectedAuthorId.length > 0
      ? options.expectedAuthorId
      : await deps.ownOwnerId();
  if (!bindingUnchanged()) return abortBinding(instanceId);
  if (legacyUnbound) {
    // Legacy device with an unbound raw Discord id: migrate it ONCE to the
    // confirmed owner identity and continue publishing. Only when no owner can
    // be confirmed do we fail closed.
    if (owner === null) {
      deps.trace('freenet_identity_backup_skipped', { reason: 'unbound-legacy-discord' });
      return { status: 'failed', reason: 'unbound-discord' };
    }
    const migrated = bindDiscordUserIdToAuthor(owner, legacyDiscordId ?? discordId);
    if (migrated === null) return abortBinding(instanceId);
    boundAuthorId = owner;
    baselineSnapshot = discordBindingSnapshot();
  } else if (boundAuthorId !== null && owner !== boundAuthorId) {
    return abortBinding(instanceId);
  }
  if (owner === null) return { status: 'failed', reason: 'no-identity' };
  if (isLocalOnlyBackupBlocked({ authorId: owner, discordId })) {
    deps.trace('freenet_identity_backup_skipped', { reason: 'local-only' });
    return { status: 'local-only' };
  }
  const blob = await deps.exportBlob();
  if (!bindingUnchanged()) return abortBinding(instanceId);
  if (blob === null) return { status: 'failed', reason: 'no-blob' };

  const current = await deps.getState(instanceId);
  if (!bindingUnchanged()) return abortBinding(instanceId);
  let version = 1;
  if (current !== null) {
    if (current.owner !== owner) {
      deps.trace('freenet_identity_backup_foreign_owner', {
        instanceId,
        owner: current.owner,
      });
      // Never retry overwriting another owner's slot: persist the local-only
      // block for this bound identity/Discord so background retries stop
      // issuing GET/PUT/UPDATE attempts.
      if (boundAuthorId !== null) {
        markLocalOnlyBackupBlocked({ authorId: owner, discordId });
      }
      return { status: 'foreign-owner', owner: current.owner };
    }
    if (current.blob === blob) {
      deps.trace('freenet_identity_backup_unchanged', {
        instanceId,
        version: current.version,
      });
      return { status: 'unchanged', owner, version: current.version };
    }
    version = current.version + 1;
  }

  const now = deps.now ?? Date.now;
  const signed = await deps.signBackup(discordId, blob, version, now(), owner);
  if (!bindingUnchanged()) return abortBinding(instanceId);
  if (signed === null) {
    deps.trace('freenet_identity_backup_sign_failed', { instanceId });
    return { status: 'failed', reason: 'sign-failed' };
  }

  if (current === null) {
    const wasm = await deps.contractWasm();
    if (!bindingUnchanged()) return abortBinding(instanceId);
    if (wasm === null) return { status: 'failed', reason: 'no-contract-wasm' };
    const parameters = Array.from(new TextEncoder().encode(discordId));
    const put = await deps.putInstance(instanceId, wasm, parameters);
    if (!bindingUnchanged()) return abortBinding(instanceId);
    if (!put) {
      deps.trace('freenet_identity_backup_put_failed', { instanceId });
      return { status: 'failed', reason: 'put-failed' };
    }
  }

  if (!bindingUnchanged()) return abortBinding(instanceId);
  const published = await deps.publishState(instanceId, signed);
  if (!published) {
    deps.trace('freenet_identity_backup_publish_failed', { instanceId, version });
    return { status: 'failed', reason: 'update-failed' };
  }
  deps.trace('freenet_identity_backup_published', { instanceId, owner, version });
  return { status: 'published', owner, version };
}

/* ------------------------------------------------------------------------ */
/* Restore flow (pure, injected ports)                                      */
/* ------------------------------------------------------------------------ */

export interface IdentityBackupRestoreDeps {
  instanceIdFor: (discordId: string) => Promise<string | null>;
  getState: (instanceId: string) => Promise<FreenetIdentityBackupState | null>;
  /** `freenet_identity_import_backup` — throws on a wrong password. */
  importBlob: (blob: string, password: string) => Promise<boolean>;
  trace: (event: string, data?: Record<string, unknown>) => void;
}

export type IdentityBackupRestoreOutcome =
  | { status: 'restored'; owner: string }
  | { status: 'missing' }
  | { status: 'failed'; reason: string };

/**
 * Restore this device's identity from the Discord-keyed backup.
 *
 * - no stored backup → `missing` (onboarding falls back to a new account)
 * - the blob's header author does not match the signed `owner` → `failed`
 * - the password does not open the blob → `failed` (`import-failed`)
 *
 * Fail-soft: never throws.
 */
export async function restoreIdentityBackupWith(
  discordId: string,
  password: string,
  deps: IdentityBackupRestoreDeps,
): Promise<IdentityBackupRestoreOutcome> {
  if (!discordIdIsCanonical(discordId)) {
    deps.trace('freenet_identity_backup_restore_skipped', {
      reason: 'non-canonical-discord-id',
    });
    return { status: 'failed', reason: 'non-canonical' };
  }
  const instanceId = await deps.instanceIdFor(discordId);
  if (instanceId === null) return { status: 'failed', reason: 'no-contract' };
  const state = await deps.getState(instanceId);
  if (state === null) return { status: 'missing' };
  const authorId = identityBlobAuthorId(state.blob);
  if (authorId === null || authorId !== state.owner) {
    deps.trace('freenet_identity_backup_blob_mismatch', { instanceId });
    return { status: 'failed', reason: 'blob-mismatch' };
  }
  try {
    const imported = await deps.importBlob(state.blob, password);
    if (!imported) return { status: 'failed', reason: 'import-failed' };
  } catch {
    deps.trace('freenet_identity_backup_restore_failed', { instanceId });
    return { status: 'failed', reason: 'import-failed' };
  }
  deps.trace('freenet_identity_backup_restored', { instanceId, owner: state.owner });
  return { status: 'restored', owner: state.owner };
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

/** The subset of `FreenetWsApi` this client drives (injectable for tests). */
export type FreenetIdentityBackupConnection = Pick<
  FreenetWsApi,
  'get' | 'put' | 'update' | 'disconnect'
>;

export type FreenetIdentityBackupConnectionFactory = (
  url: string,
  handler: ResponseHandler,
) => FreenetIdentityBackupConnection;

export interface FreenetIdentityBackupClientOptions {
  url?: string;
  createConnection?: FreenetIdentityBackupConnectionFactory;
  /** Decode EB1 stored state bytes to JSON bytes (default: backup decoder). */
  decodeState?: (bytes: number[] | Uint8Array) => Promise<number[] | null>;
}

const defaultConnectionFactory: FreenetIdentityBackupConnectionFactory = (url, handler) =>
  new FreenetWsApi(new URL(url), handler, '');

/**
 * Read/write client for identity backup contracts.
 *
 * Mirrors `FreenetHandleClient` (same transport, same serialized queue, same
 * fail-soft contract): GET the stored backup, PUT the contract code when this
 * node has never seen the instance, UPDATE with the signed state.
 */
export class FreenetIdentityBackupClient {
  private readonly url: string;
  private readonly createConnection: FreenetIdentityBackupConnectionFactory;
  private readonly decodeState: (bytes: number[] | Uint8Array) => Promise<number[] | null>;
  private api: FreenetIdentityBackupConnection | null = null;
  private pendingSocket: FreenetIdentityBackupConnection | null = null;
  private settleOpen: ((opened: boolean) => void) | null = null;
  private opening: Promise<FreenetIdentityBackupConnection | null> | null = null;
  /** Tail of the serialized request queue (never rejects). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: FreenetIdentityBackupClientOptions = {}) {
    this.url = options.url ?? '';
    this.createConnection = options.createConnection ?? defaultConnectionFactory;
    this.decodeState =
      options.decodeState ??
      ((bytes) => decodeEb1StateBytes('freenet_identity_backup_state_decode', bytes));
  }

  /** True once the socket is open. */
  get isConnected(): boolean {
    return this.api !== null;
  }

  private key(instanceId: string): ContractKey | null {
    try {
      const bytes = ContractKey.fromInstanceId(instanceId).bytes();
      return new ContractKey(bytes, bytes);
    } catch {
      return null;
    }
  }

  private handler(holder: {
    socket: FreenetIdentityBackupConnection | null;
    error?: string;
  }): ResponseHandler {
    // Ghost events from a socket that was already dropped must not tear down a
    // newer session.
    const isCurrent = (): boolean =>
      holder.socket === null ||
      holder.socket === this.api ||
      holder.socket === this.pendingSocket;
    return {
      onOpen: () => {
        holder.error = undefined;
        if (!isCurrent()) return;
        this.settle(true);
      },
      onClose: (code: number, reason: string) => {
        holder.error = `close ${code}${reason ? `: ${reason}` : ''}`;
        if (!isCurrent()) return;
        this.drop(holder.error);
      },
      onContractPut: () => {},
      onContractGet: () => {},
      onContractUpdate: () => {},
      onContractUpdateNotification: () => {},
      onContractNotFound: () => {},
      onDelegateResponse: () => {},
      onErr: (response) => {
        holder.error = `host error: ${freenetErrorReason(response)}`;
        if (!isCurrent()) return;
        this.drop(holder.error);
      },
    };
  }

  private settle(opened: boolean): void {
    const settle = this.settleOpen;
    this.settleOpen = null;
    settle?.(opened);
  }

  /** The node dropped us (or the connect failed): wake any open() waiter
   *  immediately with `false` instead of letting it wait out the timeout. */
  private drop(reason?: string): void {
    this.settle(false);
    const api = this.api;
    this.api = null;
    this.opening = null;
    if (api === null) return;
    trace('identity', 'freenet_ws_disconnected', {
      reason: reason ?? 'disconnected',
    });
    try {
      void api.disconnect(new DisconnectRequest()).catch(() => undefined);
    } catch {
      // Already closed.
    }
  }

  private async connect(): Promise<FreenetIdentityBackupConnection | null> {
    if (this.api !== null) return this.api;
    if (this.opening !== null) return this.opening;
    const attempt = this.open();
    this.opening = attempt;
    try {
      return await attempt;
    } finally {
      if (this.opening === attempt) this.opening = null;
    }
  }

  private async open(): Promise<FreenetIdentityBackupConnection | null> {
    const startedAt = Date.now();
    await ensureFreenetNodeToken();
    const url = this.url.length > 0 ? this.url : resolveFreenetTimelineWsUrl();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let api: FreenetIdentityBackupConnection | null = null;
    let holder: { socket: FreenetIdentityBackupConnection | null; error?: string } | null =
      null;
    try {
      const opened = new Promise<boolean>((resolve) => {
        this.settleOpen = resolve;
      });
      holder = { socket: null };
      api = this.createConnection(url, this.handler(holder));
      holder.socket = api;
      this.pendingSocket = api;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), FREENET_TIMELINE_CONNECT_TIMEOUT_MS);
      });
      const ok = await Promise.race([opened, timeout]);
      if (!ok) {
        const reason = holder.error ?? 'connect timeout';
        try {
          void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        } catch {
          // Already closed.
        }
        trace('identity', 'freenet_ws_connect', {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return null;
      }
      this.api = api;
      trace('identity', 'freenet_ws_connect', {
        ok: true,
        ms: Date.now() - startedAt,
      });
      return api;
    } catch (error) {
      trace('identity', 'freenet_ws_connect', {
        ok: false,
        ms: Date.now() - startedAt,
        reason: freenetErrorReason(error),
      });
      return null;
    } finally {
      if (api !== null && this.pendingSocket === api) this.pendingSocket = null;
      this.settleOpen = null;
      if (timer !== null) clearTimeout(timer);
    }
  }

  private enqueue<T>(
    op: 'get' | 'update' | 'put',
    run: (api: FreenetIdentityBackupConnection) => Promise<T>,
  ): Promise<T | null> {
    const startedAt = Date.now();
    const step = this.queue.then(async () => {
      const api = await this.connect();
      if (api === null) {
        trace('identity', `freenet_ws_${op}`, {
          ok: false,
          ms: Date.now() - startedAt,
          reason: 'offline',
        });
        return null;
      }
      try {
        const value = await run(api);
        trace('identity', `freenet_ws_${op}`, {
          ok: true,
          ms: Date.now() - startedAt,
        });
        return value;
      } catch (error) {
        trace('identity', `freenet_ws_${op}`, {
          ok: false,
          ms: Date.now() - startedAt,
          reason: freenetErrorReason(error),
        });
        return null;
      }
    });
    this.queue = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  }

  /**
   * Read the stored backup; `null` when the instance is not hosted here, not
   * published yet, unreadable or offline.
   */
  async getBackupState(instanceId: string): Promise<FreenetIdentityBackupState | null> {
    const key = this.key(instanceId);
    if (key === null) return null;
    const response = await this.enqueue('get', (api) =>
      api.get(new GetRequest(key, false)),
    );
    if (response === null) return null;
    let state = response.state;
    if (isEb1State(state)) {
      const decoded = await this.decodeState(state);
      if (decoded === null) return null;
      state = decoded;
    }
    return parseFreenetIdentityBackupStateBytes(state);
  }

  /**
   * Host the backup instance: PUT the contract code with the Discord id as its
   * parameters and `null` as the initial state ("nothing published yet").
   */
  async putBackupInstance(
    instanceId: string,
    wasmBytes: number[],
    parameters: number[],
  ): Promise<boolean> {
    const key = this.key(instanceId);
    if (key === null) return false;
    let container: ContractContainer;
    try {
      container = new ContractContainer(
        ContractType.WasmContractV1,
        // The WASM bytes must be a real `ContractCodeT` (it owns `pack()`);
        // `codeHash` is left empty because the node hashes the code itself.
        // `RelatedContracts` is a REQUIRED FlatBuffers field, so an empty
        // `RelatedContractsT` must be passed (a `null` makes `pack()` throw).
        new WasmContractV1(new ContractCodeT(wasmBytes, []), parameters, key),
      );
    } catch {
      return false;
    }
    const initial = Array.from(new TextEncoder().encode('null'));
    const request = new PutRequest(
      container,
      initial,
      new RelatedContractsT([]),
      false,
      false,
    );
    const done = await this.enqueue('put', async (api) => {
      try {
        await api.put(request);
        return true;
      } catch {
        // The node stores the contract, but its PutResponse can land after the
        // stdlib's 30 s request timeout (measured: the WASM is on disk and the
        // contract is hosted, yet the promise rejects). Verify by GET: a hosted
        // instance answers (even with the initial `null` state).
        try {
          await api.get(new GetRequest(key, false));
          return true;
        } catch {
          return false;
        }
      }
    });
    return done === true;
  }

  /** Send one signed backup state as a delta update. */
  async publishBackupState(
    instanceId: string,
    state: FreenetIdentityBackupState,
  ): Promise<boolean> {
    const key = this.key(instanceId);
    if (key === null) return false;
    const payload = Array.from(new TextEncoder().encode(JSON.stringify(state)));
    const update = new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload));
    const done = await this.enqueue('update', async (api) => {
      await api.update(new UpdateRequest(key, update));
      return true;
    });
    return done === true;
  }

  /** Close the socket (safe to call repeatedly). */
  disconnect(): void {
    this.drop();
  }
}
