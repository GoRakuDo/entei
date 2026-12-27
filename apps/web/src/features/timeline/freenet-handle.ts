/**
 * Freenet handles — the web half of `crates/entei-freenet-handle-contract`.
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.13.
 *
 * ## What a handle contract is
 *
 * One instance PER HANDLE: `parameters` is the canonical handle slug
 * (`yosiakefas`, no `@`, lowercase), so the instance id is
 * `base58(BLAKE3(code_hash ‖ parameters))` and the parameter set IS the
 * uniqueness key. One handle = one instance, and that instance holds exactly
 * one signed state:
 *
 * ```json
 * { "handle": "yosiakefas", "owner": "<base58 identity id>", "pubkey": "…",
 *   "sig": "…", "claimed_at": 1730000000000, "released": false }
 * ```
 *
 * ## Who signs, who sends
 *
 * Same split as the profile (`freenet-profile.ts`): Rust signs and supplies the
 * instance id + the bundled WASM (`freenet_handle_sign_claim` /
 * `freenet_handle_sign_release` / `freenet_handle_instance_id` /
 * `freenet_handle_contract_wasm`), and THIS layer speaks the node's WebSocket
 * API. The contract itself enforces the uniqueness rule: a claim by a second
 * identity on an active claim is refused by the node, which is why the client
 * only has to send the state and report what happened.
 *
 * ## Lifecycle
 *
 * - **claim**: PUT the instance (code + the handle as parameters, initial state
 *   `null`) if it is not hosted yet, then UPDATE with the signed claim. A PUT
 *   with `null` on an already-claimed instance is a no-op (`update_state` sees
 *   no candidate), so re-running this is safe: the contract answers "taken".
 * - **release**: UPDATE with a `released: true` state signed by the current
 *   owner. After that ANY identity may claim it again.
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

/** Contract cap on a canonical handle (`MAX_HANDLE_BYTES`), in UTF-8 bytes.
 *
 * **24** — this is the instance key (one handle = one instance), NOT a display
 * cap, so it is tighter than `FREENET_MAX_HANDLE_BYTES` (64, the signed display
 * name in posts/profiles). Keep the two distinct.
 */
export const FREENET_HANDLE_MAX_BYTES = 24;

/** One handle state exactly as the contract stores it. */
export interface FreenetHandleState {
  /** Canonical slug: `[a-z0-9_.]`, no leading or trailing `_`/`.`. */
  handle: string;
  /** Base58 identity id of the owner (or of the releasing owner). */
  owner: string;
  /** Hex `VerifyingKeySet::to_bytes()`. */
  pubkey: string;
  /** Hex `SignatureSet::to_bytes()` over the canonical handle payload. */
  sig: string;
  /** Unix epoch milliseconds (client clock, display only). */
  claimed_at: number;
  /** `true` when the owner released the handle (nobody owns it any more). */
  released: boolean;
}

/** Who holds a handle right now, as the onboarding check needs it. */
export interface HandleOwnership {
  owner: string;
  /** `false` when the handle was released (or never claimed). */
  claimed: boolean;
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

/**
 * Whether `handle` is a canonical slug — the SAME rule the contract enforces
 * (`handle_is_canonical` in `crates/entei-freenet-handle-contract/src/lib.rs`).
 *
 * Duplicated here so the web layer never even asks the node about a name the
 * contract would refuse in `validate_state`. The contract remains the authority;
 * a drift would only cost one wasted request, never a wrong claim.
 */
export function handleIsCanonical(handle: string): boolean {
  if (handle.length === 0 || handle.length > FREENET_HANDLE_MAX_BYTES) return false;
  if (!/^[a-z0-9_.]+$/.test(handle)) return false;
  return !/^[_.]|[_.]$/.test(handle);
}

/** Prefix of the generated handle when nothing canonical survives a name. */
const FALLBACK_HANDLE_PREFIX = 'entei';

/**
 * The canonical slug for any candidate, guaranteed to pass
 * [`handleIsCanonical`] — so a name can never make a claim silently
 * impossible (the contract would refuse the parameters and the claim would
 * never happen).
 *
 * - already canonical → returned unchanged
 * - over the 24-byte cap → cut at the cap, stripping any `_`/`.` the cut
 *   exposed (a trailing separator would make it non-canonical again)
 * - nothing canonical survives (a Japanese-only name, punctuation only) → a
 *   generated `entei_<4 base36>` (a fixed fallback would collide with the
 *   next reader who typed no ASCII name; `entei_xxxx` is 10 bytes, so it always
 *   fits inside the 24-byte cap)
 */
export function canonicalizeHandle(candidate: string): string {
  const slug = clampHandleSlug(candidate.trim().toLowerCase());
  if (handleIsCanonical(slug)) return slug;
  return generateFallbackHandle();
}

function clampHandleSlug(slug: string): string {
  if (slug.length <= FREENET_HANDLE_MAX_BYTES) return slug;
  return slug.slice(0, FREENET_HANDLE_MAX_BYTES).replace(/[_.]+$/g, '');
}

function generateFallbackHandle(): string {
  const suffix = Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 4);
  return `${FALLBACK_HANDLE_PREFIX}_${suffix.padEnd(4, '0')}`;
}

/**
 * Narrow one wire handle state; `null` when a field is missing or out of
 * bounds. Fail-closed, like the profile parser: a record the contract would
 * reject is dropped rather than trusted.
 */
export function parseFreenetHandleState(raw: unknown): FreenetHandleState | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const { handle, owner, pubkey, sig, claimed_at, released } = record;
  if (typeof handle !== 'string' || !handleIsCanonical(handle)) return null;
  if (typeof owner !== 'string' || owner.length === 0 || owner.length > 64) return null;
  if (typeof pubkey !== 'string' || !isLowerHex(pubkey) || pubkey.length > 128) return null;
  if (typeof sig !== 'string' || !isLowerHex(sig) || sig.length > 512) return null;
  if (typeof claimed_at !== 'number' || !Number.isFinite(claimed_at)) return null;
  if (typeof released !== 'boolean') return null;
  return { handle, owner, pubkey, sig, claimed_at, released };
}

/**
 * Decode contract state bytes. Empty bytes and `null` both mean "nobody has
 * claimed this handle yet" — not an error.
 */
export function parseFreenetHandleStateBytes(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetHandleState | null {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0 || text === 'null') return null;
  try {
    return parseFreenetHandleState(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * The ownership view of a stored state: `null` when nothing is stored, and
 * `claimed: false` for a released handle (which is free for anyone to claim).
 */
export function handleOwnershipOf(
  state: FreenetHandleState | null,
): HandleOwnership | null {
  if (state === null) return null;
  return { owner: state.owner, claimed: !state.released };
}

/* ------------------------------------------------------------------------ */
/* Claim / release flows (pure, injected ports)                            */
/* ------------------------------------------------------------------------ */

/** What a claim attempt ended as. */
export type HandleClaimOutcome =
  | { status: 'claimed'; owner: string; state: FreenetHandleState }
  | { status: 'taken'; owner: string }
  | { status: 'failed'; reason: string };

/** What a release attempt ended as. */
export type HandleReleaseOutcome =
  | { status: 'released' }
  | { status: 'not-owner'; owner: string }
  | { status: 'failed'; reason: string };

/** Ports the claim/release flows need; `freenet-handle-runtime.ts` wires the real ones. */
export interface HandleFlowDeps {
  /** `freenet_handle_instance_id` — null when unavailable/non-canonical. */
  instanceIdFor: (handle: string) => Promise<string | null>;
  /** The unlocked identity's id (`freenet_identity_status.authorId`), or null. */
  ownOwnerId: () => Promise<string | null>;
  /**
   * `freenet_handle_sign_claim` — Rust signs, JS only forwards.
   * `expectedAuthorId` is the owner resolved at flow start (NOT re-read before
   * signing): an identity switch mid-flow must make Rust refuse, not re-target.
   */
  signClaim: (
    handle: string,
    claimedAt: number,
    expectedAuthorId: string,
  ) => Promise<FreenetHandleState | null>;
  /** `freenet_handle_sign_release` — Rust signs (same owner guard). */
  signRelease: (
    handle: string,
    claimedAt: number,
    expectedAuthorId: string,
  ) => Promise<FreenetHandleState | null>;
  /** `freenet_handle_contract_wasm` — the code a PUT carries. */
  contractWasm: () => Promise<number[] | null>;
  getState: (instanceId: string) => Promise<FreenetHandleState | null>;
  putInstance: (
    instanceId: string,
    wasm: number[],
    parameters: number[],
  ) => Promise<boolean>;
  publishState: (instanceId: string, state: FreenetHandleState) => Promise<boolean>;
  trace: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

/**
 * Claim `handle` for the unlocked identity.
 *
 * Order matters: read the contract FIRST, so an active claim by someone else is
 * reported as `taken` without ever signing, and an active claim of OUR OWN is
 * reported as `claimed` with no write at all. Otherwise sign (Rust), host the
 * instance if this node has never seen it (PUT), then send the signed claim
 * (UPDATE). A PUT with `null` state on an already-claimed instance is a no-op
 * (`update_state` sees no candidate), so this is safe to re-run after a failure.
 *
 * `handle` must already be normalized (`normalizeProfileUsername`); a
 * non-canonical one is refused here, never silently fixed up.
 */
export async function claimHandleWith(
  handle: string,
  deps: HandleFlowDeps,
): Promise<HandleClaimOutcome> {
  if (!handleIsCanonical(handle)) {
    // A handle the contract would refuse has no instance at all, so nothing is
    // sent — but the skip is traced rather than swallowed (a silent skip is
    // indistinguishable from a claim that worked).
    deps.trace('freenet_handle_claim_skipped', { handle, reason: 'non-canonical' });
    return { status: 'failed', reason: 'non-canonical' };
  }
  const instanceId = await deps.instanceIdFor(handle);
  if (instanceId === null) return { status: 'failed', reason: 'no-contract' };
  const owner = await deps.ownOwnerId();
  if (owner === null) return { status: 'failed', reason: 'no-identity' };

  // 1. Read what the contract currently holds.
  const current = await deps.getState(instanceId);
  const holder = handleOwnershipOf(current);
  if (current !== null && holder !== null && holder.claimed) {
    if (holder.owner !== owner) return { status: 'taken', owner: holder.owner };
    // Already ours and still active: the contract keeps an active claim
    // immutable (a re-claim must be byte-identical, so a fresh `claimed_at`
    // would be refused). Nothing to sign or write — the state we read IS the
    // claim, and this keeps the flow idempotent after an offline failure.
    deps.trace('freenet_handle_already_owned', { handle, instanceId });
    return { status: 'claimed', owner, state: current };
  }

  // 2. Sign the claim with the unlocked seed (Rust owns the payload).
  const now = deps.now ?? Date.now;
  const signed = await deps.signClaim(handle, now(), owner);
  if (signed === null) {
    deps.trace('freenet_handle_sign_claim_failed', { handle });
    return { status: 'failed', reason: 'sign-failed' };
  }

  // 3. Host the instance if this node has never seen it. The GET above failing
  //    is exactly that case (an unclaimed-but-hosted instance reads as `null`
  //    too, so a PUT here is a harmless no-op re-validation in that case).
  if (current === null) {
    const wasm = await deps.contractWasm();
    if (wasm === null) return { status: 'failed', reason: 'no-contract-wasm' };
    const parameters = Array.from(new TextEncoder().encode(handle));
    const put = await deps.putInstance(instanceId, wasm, parameters);
    if (!put) {
      deps.trace('freenet_handle_put_failed', { handle, instanceId });
      return { status: 'failed', reason: 'put-failed' };
    }
  }

  // 4. Send the signed claim.
  const published = await deps.publishState(instanceId, signed);
  if (!published) {
    // The node refused the delta. Re-read to tell "someone else took it" apart
    // from a transport failure: only the former is something the reader can act
    // on, and it is what the contract's own rule says.
    const after = handleOwnershipOf(await deps.getState(instanceId));
    if (after !== null && after.claimed && after.owner !== owner) {
      return { status: 'taken', owner: after.owner };
    }
    deps.trace('freenet_handle_claim_failed', { handle, instanceId });
    return { status: 'failed', reason: 'update-failed' };
  }
  deps.trace('freenet_handle_claim', { handle, instanceId, owner });
  return { status: 'claimed', owner, state: signed };
}

/**
 * Release `handle` so another identity can claim it.
 *
 * Only the current owner can do this: the contract enforces it (a release
 * signed by anyone else is an invalid delta), and this checks the owner first
 * so a non-owner gets `not-owner` without a wasted signature.
 */
export async function releaseHandleWith(
  handle: string,
  deps: HandleFlowDeps,
): Promise<HandleReleaseOutcome> {
  if (!handleIsCanonical(handle)) {
    deps.trace('freenet_handle_release_skipped', { handle, reason: 'non-canonical' });
    return { status: 'failed', reason: 'non-canonical' };
  }
  const instanceId = await deps.instanceIdFor(handle);
  if (instanceId === null) return { status: 'failed', reason: 'no-contract' };
  const owner = await deps.ownOwnerId();
  if (owner === null) return { status: 'failed', reason: 'no-identity' };

  const holder = handleOwnershipOf(await deps.getState(instanceId));
  if (holder === null || !holder.claimed) {
    return { status: 'failed', reason: 'not-claimed' };
  }
  if (holder.owner !== owner) return { status: 'not-owner', owner: holder.owner };

  const now = deps.now ?? Date.now;
  const signed = await deps.signRelease(handle, now(), owner);
  if (signed === null) {
    deps.trace('freenet_handle_sign_release_failed', { handle });
    return { status: 'failed', reason: 'sign-failed' };
  }
  const published = await deps.publishState(instanceId, signed);
  if (!published) {
    deps.trace('freenet_handle_release_failed', { handle, instanceId });
    return { status: 'failed', reason: 'update-failed' };
  }
  deps.trace('freenet_handle_release', { handle, instanceId, owner });
  return { status: 'released' };
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

/** The subset of `FreenetWsApi` this client drives (injectable for tests). */
export type FreenetHandleConnection = Pick<
  FreenetWsApi,
  'get' | 'put' | 'update' | 'disconnect'
>;

export type FreenetHandleConnectionFactory = (
  url: string,
  handler: ResponseHandler,
) => FreenetHandleConnection;

export interface FreenetHandleClientOptions {
  url?: string;
  createConnection?: FreenetHandleConnectionFactory;
  /** Decode EB1 stored state bytes to JSON bytes (default: handle decoder). */
  decodeState?: (bytes: number[] | Uint8Array) => Promise<number[] | null>;
}

const defaultConnectionFactory: FreenetHandleConnectionFactory = (url, handler) =>
  new FreenetWsApi(new URL(url), handler, '');

/**
 * Read/write client for handle contracts.
 *
 * Sits alongside `FreenetProfileClient` (same transport, same queue rules, same
 * fail-soft contract) and adds the one thing handles need that profiles never
 * did: a PUT, because a handle instance must be hosted by this node before the
 * first claim can update it.
 *
 * - every method is fail-safe (`null` / `false`, never a throw);
 * - requests are SERIALIZED through one queue (the stdlib carries no request
 *   id, so two concurrent requests would resolve each other's response).
 */
export class FreenetHandleClient {
  private readonly url: string;
  private readonly createConnection: FreenetHandleConnectionFactory;
  private readonly decodeState: (bytes: number[] | Uint8Array) => Promise<number[] | null>;
  private api: FreenetHandleConnection | null = null;
  private pendingSocket: FreenetHandleConnection | null = null;
  private settleOpen: ((opened: boolean) => void) | null = null;
  private opening: Promise<FreenetHandleConnection | null> | null = null;
  /** Tail of the serialized request queue (never rejects). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: FreenetHandleClientOptions = {}) {
    this.url = options.url ?? '';
    this.createConnection = options.createConnection ?? defaultConnectionFactory;
    this.decodeState =
      options.decodeState ??
      ((bytes) => decodeEb1StateBytes('freenet_handle_state_decode', bytes));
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
    socket: FreenetHandleConnection | null;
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

  /** The node dropped us: the next call reconnects. */
  private drop(reason?: string): void {
    this.settle(false);
    const api = this.api;
    this.api = null;
    this.opening = null;
    if (api === null) return;
    trace('handle', 'freenet_ws_disconnected', {
      reason: reason ?? 'disconnected',
    });
    try {
      void api.disconnect(new DisconnectRequest()).catch(() => undefined);
    } catch {
      // Already closed.
    }
  }

  private async connect(): Promise<FreenetHandleConnection | null> {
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

  private async open(): Promise<FreenetHandleConnection | null> {
    const startedAt = Date.now();
    await ensureFreenetNodeToken();
    const url = this.url.length > 0 ? this.url : resolveFreenetTimelineWsUrl();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let api: FreenetHandleConnection | null = null;
    let holder: { socket: FreenetHandleConnection | null; error?: string } | null = null;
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
        trace('handle', 'freenet_ws_connect', {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return null;
      }
      this.api = api;
      trace('handle', 'freenet_ws_connect', {
        ok: true,
        ms: Date.now() - startedAt,
      });
      return api;
    } catch (error) {
      trace('handle', 'freenet_ws_connect', {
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
    run: (api: FreenetHandleConnection) => Promise<T>,
  ): Promise<T | null> {
    const startedAt = Date.now();
    const step = this.queue.then(async () => {
      const api = await this.connect();
      if (api === null) {
        trace('handle', `freenet_ws_${op}`, {
          ok: false,
          ms: Date.now() - startedAt,
          reason: 'offline',
        });
        return null;
      }
      try {
        const value = await run(api);
        trace('handle', `freenet_ws_${op}`, {
          ok: true,
          ms: Date.now() - startedAt,
        });
        return value;
      } catch (error) {
        trace('handle', `freenet_ws_${op}`, {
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
   * Read the stored handle state; `null` when the instance is not hosted here,
   * not claimed yet, unreadable or offline.
   */
  async getHandleState(instanceId: string): Promise<FreenetHandleState | null> {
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
    return parseFreenetHandleStateBytes(state);
  }

  /**
   * Host the handle instance: PUT the contract code with the handle as its
   * parameters and `null` as the initial state ("nobody has claimed yet").
   *
   * `false` means the PUT did not land (offline, or the node refused it).
   */
  async putHandleInstance(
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

  /** Send one signed handle state (claim or release) as a delta update. */
  async publishHandleState(
    instanceId: string,
    state: FreenetHandleState,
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
