// Entei gateway directory Worker.
//
// Two jobs, both deliberately tiny (Fetch + KV + WebCrypto only, no deps):
//   1. `POST /announce` — an Entei app node declares itself with an Ed25519
//      signature. Only `reachable: true` records are stored: a publicly
//      reachable node publishes `addr` + `pubkeyHex` other devices can dial
//      as an entry point. `reachable: false` is liveness only: it is
//      validated and acknowledged without writing a `gw:` record (no key
//      bloat; only the `rl:<ip>` rate-limit counter advances, like any
//      verified announce). A successful response echoes the caller's IPv4
//      as seen by Cloudflare (`ip`, from `cf-connecting-ip`; null when the
//      header is absent) so a device behind NAT can build its own `addr`
//      from that IP plus its node's listening port.
//   2. `GET /gateways` — the entry-point list for app nodes: only stored
//      `gw:<pubkeyHex>` records within the TTL window (10 min), newest
//      `lastSeen` first, at most `MAX_GATEWAYS`.
//
// Identity binding: `nodeId` MUST equal `pubkeyHex`, the node's raw 32-byte
// Ed25519 public key (64 lowercase hex). `sig` is the 64-byte Ed25519
// signature by that key over the canonical announcement message
// `announceMessageBytes(nodeId, addr, ts)` — the same framing freenet-crypto's
// `SigningKeySet::sign("entei-gateway-directory:v1", payload)` signs, so the
// Rust client's signature verifies here (see `freenet_identity.rs`). Nobody
// can overwrite another node's entry because the KV key is derived from the
// verified key itself.
//
// The join-gate credential (docs/FREENET_SOCIAL_TIMELINE.md §11) is NEVER
// part of this protocol: the Worker only sees public data (public key, addr,
// timestamp, signature).
//
// Rate limiting is a best-effort KV counter per client IP (fail-open: a KV
// failure must not block announcements). The counter is only advanced AFTER
// the announce passes shape, freshness and Ed25519 signature checks, so a
// forged POST costs zero KV writes and cannot drain the free-tier write
// budget. It is a read-modify-write on KV and therefore not atomic under
// concurrency — it slows simple floods only; the real protection is the
// Cloudflare edge in front of it. `wrangler.toml` documents the manual deploy
// steps, the KV binding name (`ENTEI_GW_KV`) and the KV free-tier write
// budget.

export const TTL_SECONDS = 600;
export const MAX_GATEWAYS = 16;
export const MAX_BODY_BYTES = 2048;
/** Rate-limit window (5 min) and per-IP cap within it. */
export const RATE_WINDOW_SECONDS = 300;
export const RATE_LIMIT_PER_WINDOW = 30;
export const ANNOUNCE_DOMAIN = "entei-gateway-directory:v1";

/** KV key prefix for the entry-point list (`reachable: true` only). */
export const GATEWAY_PREFIX = "gw:";
const RATE_PREFIX = "rl:";

/** Upper bound on KV list pages / keys scanned per `GET /gateways`. */
export const MAX_LIST_PAGES = 10;
export const MAX_LIST_KEYS = 500;
/** How many KV `get`s are issued concurrently while building the list. */
export const GET_CONCURRENCY = 16;

// Hex fields are accepted in lowercase only: the hex string is signed and
// stored verbatim, so an uppercase spelling would fail signature verification
// with a misleading "invalid signature". Rejecting it up front names the field.
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const PORT = /^[0-9]{1,5}$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

/** `host:port` with an IPv4 or DNS hostname and a port in 1..=65535. */
export function isValidAddr(addr) {
  if (typeof addr !== "string" || addr.length < 3 || addr.length > 300) return false;
  const colon = addr.lastIndexOf(":");
  if (colon <= 0) return false;
  const host = addr.slice(0, colon);
  const portText = addr.slice(colon + 1);
  if (!PORT.test(portText)) return false;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (host.length > 253) return false;
  // Bare IPv4 (no brackets; freenet's `--gateway` entry is host:port,pubkey).
  if (/^[0-9.]+$/.test(host)) {
    const parts = host.split(".");
    if (parts.length !== 4) return false;
    return parts.every((p) => /^[0-9]{1,3}$/.test(p) && Number(p) <= 255);
  }
  // Plain DNS hostname: dot-separated labels, no leading/trailing hyphen.
  return host.split(".").every((label) => HOST_LABEL.test(label));
}

export function isValidPubkeyHex(pubkeyHex) {
  return typeof pubkeyHex === "string" && HEX64.test(pubkeyHex);
}

/**
 * The exact bytes an announce signature covers.
 *
 * Framing matches freenet-crypto's `signed_message(domain, AlgId::ED25519,
 * payload)`: `u32be(domain.len) || domain || u16be(0x0001) || payload`, with
 * `payload = "<nodeId>|<addr or empty>|<ts>"`.
 */
export function announceMessageBytes(nodeId, addr, ts) {
  const domain = new TextEncoder().encode(ANNOUNCE_DOMAIN);
  const payload = new TextEncoder().encode(`${nodeId}|${addr ?? ""}|${ts}`);
  const out = new Uint8Array(4 + domain.length + 2 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, domain.length, false);
  out.set(domain, 4);
  view.setUint16(4 + domain.length, 0x0001, false);
  out.set(payload, 4 + domain.length + 2);
  return out;
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Validate an announce body (shape only; the signature is verified async in
 * `verifyAnnounceSignature`). Returns `{ ok: true, record }` or
 * `{ ok: false, error }`.
 */
export function validateAnnounce(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const { nodeId, addr, pubkeyHex, reachable, ts, sig } = body;
  if (typeof reachable !== "boolean") {
    return { ok: false, error: "reachable must be a boolean" };
  }
  if (typeof pubkeyHex !== "string" || !isValidPubkeyHex(pubkeyHex)) {
    return { ok: false, error: "pubkeyHex must be 64 lowercase hex chars" };
  }
  if (typeof nodeId !== "string" || !isValidPubkeyHex(nodeId)) {
    return { ok: false, error: "nodeId must be 64 lowercase hex chars (the node's public key)" };
  }
  if (nodeId !== pubkeyHex) {
    return { ok: false, error: "nodeId must equal pubkeyHex" };
  }
  if (typeof sig !== "string" || !HEX128.test(sig)) {
    return { ok: false, error: "sig must be 128 lowercase hex chars (Ed25519)" };
  }
  if (addr !== null && addr !== undefined && !isValidAddr(addr)) {
    return { ok: false, error: "addr must be host:port" };
  }
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
    return { ok: false, error: "ts must be a non-negative number" };
  }
  if (reachable && !addr) {
    return { ok: false, error: "reachable=true requires addr" };
  }
  return {
    ok: true,
    record: {
      nodeId: pubkeyHex,
      addr: reachable ? addr : null,
      pubkeyHex,
      reachable,
      ts,
      sig,
    },
  };
}

/** Verify the Ed25519 signature over `announceMessageBytes`. */
export async function verifyAnnounceSignature(record) {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(record.pubkeyHex),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      hexToBytes(record.sig),
      announceMessageBytes(record.nodeId, record.addr, record.ts),
    );
  } catch {
    return false;
  }
}

async function readKvJson(kv, key) {
  const raw = await kv.get(key, { type: "json" });
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

/**
 * Read at most `maxBytes` of the request body as UTF-8 text. Returns `null`
 * when the body exceeds the limit (from `Content-Length` up front, or while
 * streaming when the header is absent/lying).
 */
async function readBoundedText(request, maxBytes) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // cancel failure is irrelevant: the budget is already exceeded
      }
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}

/** Best-effort per-IP counter; fail-open on any KV problem. */
async function allowRequest(env, request) {
  const kv = env?.ENTEI_GW_KV;
  if (!kv) return true;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const key = RATE_PREFIX + ip;
  try {
    const raw = await kv.get(key);
    const count = raw ? Number(raw) || 0 : 0;
    if (count >= RATE_LIMIT_PER_WINDOW) return false;
    await kv.put(key, String(count + 1), { expirationTtl: RATE_WINDOW_SECONDS });
    return true;
  } catch {
    return true;
  }
}

const IP_TEXT = /^[0-9A-Fa-f:.]{3,45}$/;

/** The caller's IP as Cloudflare reports it, or null when absent/invalid. */
export function clientIpOf(request) {
  const raw = request.headers.get("cf-connecting-ip");
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return IP_TEXT.test(trimmed) ? trimmed : null;
}

async function handleAnnounce(request, env, nowMs) {
  const text = await readBoundedText(request, MAX_BODY_BYTES);
  if (text === null) {
    return json({ ok: false, error: "body too large" }, 413);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "body must be JSON" }, 400);
  }
  const checked = validateAnnounce(body);
  if (!checked.ok) return json({ ok: false, error: checked.error }, 400);

  const record = checked.record;
  // Replay window: a signature older (or newer) than the TTL is refused
  // outright, so a captured announce cannot be replayed later.
  if (Math.abs(nowMs - record.ts) > TTL_SECONDS * 1000) {
    return json({ ok: false, error: "ts outside the freshness window" }, 400);
  }
  if (!(await verifyAnnounceSignature(record))) {
    return json({ ok: false, error: "invalid signature" }, 400);
  }

  // Rate-limit AFTER verification: a forged POST must not advance the counter
  // (that would be a free KV write per request and could exhaust the free
  // tier). Only a valid, fresh announce spends KV writes.
  if (!(await allowRequest(env, request))) {
    return json({ ok: false, error: "rate limited" }, 429);
  }

  const ip = clientIpOf(request);

  // Liveness only: acknowledged, never stored (keeps KV writes low).
  if (!record.reachable) {
    return json({ ok: true, stored: false, ip });
  }

  const kv = env?.ENTEI_GW_KV;
  if (!kv) return json({ ok: false, error: "storage unavailable" }, 503);
  try {
    const stored = { ...record, lastSeen: nowMs };
    await kv.put(GATEWAY_PREFIX + stored.nodeId, JSON.stringify(stored), {
      expirationTtl: TTL_SECONDS,
    });
    return json({ ok: true, stored: true, ip });
  } catch {
    return json({ ok: false, error: "storage unavailable" }, 503);
  }
}

async function listGatewayKeys(kv) {
  const names = [];
  let cursor;
  for (let page = 0; page < MAX_LIST_PAGES && names.length < MAX_LIST_KEYS; page++) {
    const listed = await kv.list({ prefix: GATEWAY_PREFIX, cursor });
    for (const entry of listed?.keys ?? []) {
      names.push(entry.name);
      if (names.length >= MAX_LIST_KEYS) break;
    }
    if (listed?.list_complete !== false || !listed?.cursor) break;
    cursor = listed.cursor;
  }
  return names;
}

async function handleGateways(env, nowMs) {
  const headers = { "cache-control": "public, max-age=30" };
  const kv = env?.ENTEI_GW_KV;
  if (!kv) return json({ gateways: [], updatedAt: nowMs }, 200, headers);
  const gateways = [];
  try {
    const names = await listGatewayKeys(kv);
    for (let i = 0; i < names.length; i += GET_CONCURRENCY) {
      const batch = names.slice(i, i + GET_CONCURRENCY);
      const records = await Promise.all(
        batch.map((name) => readKvJson(kv, name).catch(() => null)),
      );
      for (const record of records) {
        if (!record || record.reachable !== true) continue;
        if (!isValidAddr(record.addr) || !isValidPubkeyHex(record.pubkeyHex)) continue;
        if (typeof record.lastSeen !== "number") continue;
        // Belt-and-braces TTL check: real KV expires on its own, but the fake
        // KV in tests (and a KV entry whose TTL just elapsed) is filtered here.
        if (nowMs - record.lastSeen > TTL_SECONDS * 1000) continue;
        gateways.push({
          addr: record.addr,
          pubkeyHex: record.pubkeyHex.toLowerCase(),
          lastSeen: record.lastSeen,
          // The signed payload is returned too so clients can re-verify an
          // entry (including a cached one) instead of trusting the Worker.
          ts: record.ts,
          sig: record.sig,
        });
      }
    }
  } catch {
    return json({ gateways: [], updatedAt: nowMs }, 200, headers);
  }
  gateways.sort((a, b) => b.lastSeen - a.lastSeen);
  return json({ gateways: gateways.slice(0, MAX_GATEWAYS), updatedAt: nowMs }, 200, headers);
}

/**
 * Request handler. Exported with injectable time so TTL/ordering behaviour is
 * testable without a real KV or clock.
 */
export async function handleRequest(request, env, nowMs = Date.now()) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true });
  }
  if (request.method === "GET" && url.pathname === "/gateways") {
    return handleGateways(env, nowMs);
  }
  if (request.method === "POST" && url.pathname === "/announce") {
    return handleAnnounce(request, env, nowMs);
  }
  return json({ ok: false, error: "not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    void ctx;
    return handleRequest(request, env);
  },
};
