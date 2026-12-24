// Entei gateway directory Worker.
//
// Two jobs, both deliberately tiny (Fetch + KV only, no dependencies):
//   1. `POST /announce` — an Entei app node declares itself. A node that is
//      reachable from the outside (`reachable: true`) also publishes the
//      `addr` + `pubkeyHex` other devices can dial as an entry point. A NAT'd
//      device announces `reachable: false`, which is liveness only and never
//      appears in the gateway list.
//   2. `GET /gateways` — the entry-point list for app nodes: only
//      `reachable: true` records within the TTL window (10 min), newest
//      `lastSeen` first, at most `MAX_GATEWAYS`.
//
// The join-gate credential (docs/FREENET_SOCIAL_TIMELINE.md §11) is NEVER
// part of this protocol: the Worker only sees public data (node id, addr,
// transport public key). A forged entry is harmless because the join gate is
// checked in the peer handshake — a fake addr simply gets refused.
//
// Rate limiting is a best-effort KV counter per client IP (fail-open: a KV
// failure must not block announcements). `wrangler.toml` documents the manual
// deploy steps and the KV binding name (`ENTEI_GW_KV`).

export const TTL_SECONDS = 600;
export const MAX_GATEWAYS = 100;
export const MAX_BODY_BYTES = 2048;
export const RATE_LIMIT_PER_MINUTE = 30;

const GATEWAY_PREFIX = "gateway:";
const RATE_PREFIX = "rl:";

const HEX64 = /^[0-9a-fA-F]{64}$/;
const NODE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PORT = /^[0-9]{1,5}$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const SIG = /^[0-9a-fA-F]{0,256}$/;

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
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
 * Validate an announce body. Returns `{ ok: true, record }` or
 * `{ ok: false, error }`.
 */
export function validateAnnounce(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const { nodeId, addr, pubkeyHex, reachable, ts, sig } = body;
  if (typeof nodeId !== "string" || !NODE_ID.test(nodeId)) {
    return { ok: false, error: "nodeId must match [A-Za-z0-9_-]{1,128}" };
  }
  if (typeof reachable !== "boolean") {
    return { ok: false, error: "reachable must be a boolean" };
  }
  if (addr !== null && addr !== undefined && !isValidAddr(addr)) {
    return { ok: false, error: "addr must be host:port" };
  }
  if (pubkeyHex !== null && pubkeyHex !== undefined && !isValidPubkeyHex(pubkeyHex)) {
    return { ok: false, error: "pubkeyHex must be 64 hex chars" };
  }
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
    return { ok: false, error: "ts must be a non-negative number" };
  }
  if (sig !== null && sig !== undefined && (typeof sig !== "string" || !SIG.test(sig))) {
    return { ok: false, error: "sig must be hex (or null)" };
  }
  // A reachable entry without both an address and a public key cannot be dialed.
  if (reachable && (!addr || !pubkeyHex)) {
    return { ok: false, error: "reachable=true requires addr and pubkeyHex" };
  }
  return {
    ok: true,
    record: {
      nodeId,
      addr: reachable ? addr : null,
      pubkeyHex: reachable ? pubkeyHex.toLowerCase() : null,
      reachable,
      ts,
      sig: typeof sig === "string" ? sig : null,
    },
  };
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

/** Best-effort per-IP counter; fail-open on any KV problem. */
async function allowRequest(env, request) {
  const kv = env?.ENTEI_GW_KV;
  if (!kv) return true;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const key = RATE_PREFIX + ip;
  try {
    const raw = await kv.get(key);
    const count = raw ? Number(raw) || 0 : 0;
    if (count >= RATE_LIMIT_PER_MINUTE) return false;
    await kv.put(key, String(count + 1), { expirationTtl: 60 });
    return true;
  } catch {
    return true;
  }
}

async function handleAnnounce(request, env, nowMs) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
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

  const kv = env?.ENTEI_GW_KV;
  if (!kv) return json({ ok: false, error: "storage unavailable" }, 503);
  try {
    const record = { ...checked.record, lastSeen: nowMs };
    await kv.put(GATEWAY_PREFIX + record.nodeId, JSON.stringify(record), {
      expirationTtl: TTL_SECONDS,
    });
    return json({ ok: true, stored: true });
  } catch {
    return json({ ok: false, error: "storage unavailable" }, 503);
  }
}

async function handleGateways(env, nowMs) {
  const kv = env?.ENTEI_GW_KV;
  if (!kv) return json({ gateways: [], updatedAt: nowMs });
  const gateways = [];
  try {
    const listed = await kv.list({ prefix: GATEWAY_PREFIX });
    const keys = listed?.keys ?? [];
    for (const entry of keys) {
      const record = await readKvJson(kv, entry.name);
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
      });
    }
  } catch {
    return json({ gateways: [], updatedAt: nowMs });
  }
  gateways.sort((a, b) => b.lastSeen - a.lastSeen);
  return json({ gateways: gateways.slice(0, MAX_GATEWAYS), updatedAt: nowMs });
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
    if (!(await allowRequest(env, request))) {
      return json({ ok: false, error: "rate limited" }, 429);
    }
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
