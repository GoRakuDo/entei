import { describe, expect, test } from "bun:test";
import {
  announceMessageBytes,
  GATEWAY_PREFIX,
  handleRequest,
  hexToBytes,
  isValidAddr,
  MAX_GATEWAYS,
  MAX_LIST_PAGES,
  RATE_LIMIT_PER_WINDOW,
  RATE_WINDOW_SECONDS,
  TTL_SECONDS,
  validateAnnounce,
  verifyAnnounceSignature,
} from "../src/index.js";

const encoder = new TextEncoder();

function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic-ish Ed25519 test identity created per test run. */
async function makeIdentity() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const raw = await crypto.subtle.exportKey("raw", kp.publicKey);
  const pubkeyHex = toHex(raw);
  return {
    pubkeyHex,
    async sign(addr, ts) {
      const msg = announceMessageBytes(pubkeyHex, addr, ts);
      const sig = await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, msg);
      return toHex(sig);
    },
  };
}

/** Minimal in-memory KV matching the Worker binding surface used by the code. */
function fakeKv({ pageSize = Infinity } = {}) {
  const store = new Map();
  let listCalls = 0;
  return {
    store,
    get listCalls() {
      return listCalls;
    },
    // Expiry is intentionally NOT simulated here: the handler does its own
    // TTL filtering against the injected clock, and that is what these tests pin.
    async get(key) {
      const entry = store.get(key);
      return entry ? entry.value : null;
    },
    async put(key, value) {
      store.set(key, { value });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "", cursor } = {}) {
      listCalls++;
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      const start = cursor ? Number(cursor) : 0;
      const end = Number.isFinite(pageSize) ? Math.min(all.length, start + pageSize) : all.length;
      const keys = all.slice(start, end);
      const list_complete = end >= all.length;
      return list_complete ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(end) };
    },
  };
}

function announceRequest(body, headers = {}) {
  return new Request("https://entei-fnaddress.gorakudo.org/announce", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function getGateways() {
  return new Request("https://entei-fnaddress.gorakudo.org/gateways");
}

const NOW = 1_730_000_000_000;

async function signedBody(identity, overrides = {}) {
  const addr = "192.168.100.46:33702";
  const ts = overrides.ts ?? NOW;
  const finalAddr = "addr" in overrides ? overrides.addr : addr;
  const sig = overrides.sig ?? (await identity.sign(finalAddr, ts));
  return {
    nodeId: identity.pubkeyHex,
    addr,
    pubkeyHex: identity.pubkeyHex,
    reachable: true,
    ts,
    sig,
    ...overrides,
  };
}

describe("validation", () => {
  test("accepts IPv4 and hostname host:port", () => {
    expect(isValidAddr("192.168.100.46:33702")).toBe(true);
    expect(isValidAddr("entei-fn.gorakudo.org:33702")).toBe(true);
    expect(isValidAddr("localhost:1")).toBe(true);
    expect(isValidAddr("example.com:65535")).toBe(true);
  });

  test("rejects malformed addr", () => {
    for (const bad of [
      "",
      "host",
      "host:",
      ":1234",
      "host:0",
      "host:65536",
      "host:abc",
      "256.1.1.1:80",
      "1.2.3:80",
      "-bad.example:80",
      "bad host:80",
      "https://host:80",
      "host:80/path",
    ]) {
      expect(isValidAddr(bad)).toBe(false);
    }
  });

  test("rejects bad nodeId/pubkey/sig/ts and non-object bodies", async () => {
    const id = await makeIdentity();
    const base = await signedBody(id);
    const ok = validateAnnounce(base);
    expect(ok.ok).toBe(true);
    expect(ok.record.nodeId).toBe(id.pubkeyHex);
    expect(ok.record.pubkeyHex).toBe(id.pubkeyHex);

    // nodeId must be the 64-hex pubkey and equal pubkeyHex.
    expect(validateAnnounce({ ...base, nodeId: "node-kasou-1" }).ok).toBe(false);
    expect(validateAnnounce({ ...base, nodeId: "" }).ok).toBe(false);
    expect(validateAnnounce({ ...base, nodeId: "x".repeat(129) }).ok).toBe(false);
    expect(
      validateAnnounce({ ...base, nodeId: "a".repeat(64), pubkeyHex: "b".repeat(64) }).ok,
    ).toBe(false);
    expect(validateAnnounce({ ...base, pubkeyHex: null }).ok).toBe(false);
    expect(validateAnnounce({ ...base, pubkeyHex: "abc" }).ok).toBe(false);
    // sig is required and must be 128 hex chars.
    expect(validateAnnounce({ ...base, sig: null }).ok).toBe(false);
    expect(validateAnnounce({ ...base, sig: "zz" }).ok).toBe(false);
    expect(validateAnnounce({ ...base, sig: "ab".repeat(64) }).ok).toBe(true);
    // reachable=true requires addr.
    expect(validateAnnounce({ ...base, addr: null }).ok).toBe(false);
    expect(validateAnnounce({ ...base, addr: "bad addr" }).ok).toBe(false);
    // ts and reachable types.
    expect(validateAnnounce({ ...base, ts: "now" }).ok).toBe(false);
    expect(validateAnnounce({ ...base, ts: -1 }).ok).toBe(false);
    expect(validateAnnounce({ ...base, reachable: "yes" }).ok).toBe(false);
    expect(validateAnnounce(null).ok).toBe(false);
    expect(validateAnnounce([]).ok).toBe(false);
  });

  test("uppercase hex is rejected up front with a named field (not 'invalid signature')", () => {
    const id = "AB".repeat(32);
    const base = {
      nodeId: id,
      addr: "192.168.100.46:33702",
      pubkeyHex: id,
      reachable: true,
      ts: NOW,
      sig: "CD".repeat(64),
    };
    const upperPubkey = validateAnnounce(base);
    expect(upperPubkey.ok).toBe(false);
    expect(upperPubkey.error).toContain("lowercase");
    const lower = id.toLowerCase();
    const upperNodeId = validateAnnounce({ ...base, nodeId: id, pubkeyHex: lower });
    expect(upperNodeId.ok).toBe(false);
    expect(upperNodeId.error).toContain("lowercase");
    const upperSig = validateAnnounce({ ...base, nodeId: lower, pubkeyHex: lower });
    expect(upperSig.ok).toBe(false);
    expect(upperSig.error).toContain("lowercase");
    expect(isValidAddr("192.168.100.46:33702")).toBe(true);
  });

  test("reachable=false liveness is accepted (signed) and needs no addr", async () => {
    const id = await makeIdentity();
    const body = await signedBody(id, { reachable: false, addr: null });
    const result = validateAnnounce(body);
    expect(result.ok).toBe(true);
    expect(result.record.addr).toBeNull();
    expect(result.record.reachable).toBe(false);
  });
});

describe("signature verification", () => {
  test("verifies the exact vector signed by the Rust client (freenet-crypto framing)", async () => {
    // Same seed/payload as the Rust test `gateway_announce_signature_is_deterministic_and_verifiable`
    // in src-tauri/src/freenet_node.rs: seed [7u8; 32], payload "x|10.0.0.2:33702|1730000000000".
    const record = {
      nodeId: "x",
      addr: "10.0.0.2:33702",
      ts: 1_730_000_000_000,
      pubkeyHex: "50682ea921df075e8d392a6d5a7197ca8cfcde639da2ac4d20969e8bd45fa1e4",
      sig: "e1b574142af5d933af90071783b2709546414ee60e25282927e9a4b2f036e7822e483c69ea0dc44ecdcdca1fd9e0bd2c59f1bf41fde45f537404223664312400",
    };
    expect(await verifyAnnounceSignature(record)).toBe(true);
    // Any tampering with the signed fields fails.
    expect(await verifyAnnounceSignature({ ...record, addr: "10.0.0.9:33702" })).toBe(false);
    expect(await verifyAnnounceSignature({ ...record, ts: record.ts + 1 })).toBe(false);
    expect(await verifyAnnounceSignature({ ...record, nodeId: "y" })).toBe(false);
    expect(await verifyAnnounceSignature({ ...record, sig: "00".repeat(64) })).toBe(false);
    expect(hexToBytes(record.pubkeyHex).length).toBe(32);
  });
});

describe("announce → gateways", () => {
  test("signed reachable announce shows up in /gateways under gw:<pubkey>", async () => {
    const id = await makeIdentity();
    const kv = fakeKv();
    const env = { ENTEI_GW_KV: kv };
    const signed = await signedBody(id);
    const res = await handleRequest(announceRequest(signed), env, NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stored: true, ip: null });
    // Stored under `gw:` only (listing prefix), not `gateway:`.
    expect([...kv.store.keys()]).toContain(GATEWAY_PREFIX + id.pubkeyHex);

    const listRes = await handleRequest(getGateways(), env, NOW + 1000);
    expect(listRes.headers.get("cache-control")).toBe("public, max-age=30");
    const body = await listRes.json();
    expect(body.gateways).toEqual([
      {
        addr: "192.168.100.46:33702",
        pubkeyHex: id.pubkeyHex,
        lastSeen: NOW,
        ts: signed.ts,
        sig: signed.sig,
      },
    ]);
    expect(body.updatedAt).toBe(NOW + 1000);
    expect(listRes.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("reachable=false is acknowledged as liveness only and never written to KV", async () => {
    const id = await makeIdentity();
    const kv = fakeKv();
    const env = { ENTEI_GW_KV: kv };
    const res = await handleRequest(
      announceRequest(await signedBody(id, { reachable: false, addr: null })),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stored: false, ip: null });
    // Only the rate-limit counter is written (and only for the IP-keyed rl:),
    // never a `gw:` entry.
    expect([...kv.store.keys()].filter((k) => k.startsWith(GATEWAY_PREFIX))).toEqual([]);
    const body = await (await handleRequest(getGateways(), env, NOW)).json();
    expect(body.gateways).toEqual([]);
  });

  test("successful announce echoes the caller IP from cf-connecting-ip", async () => {
    const id = await makeIdentity();
    const env = { ENTEI_GW_KV: fakeKv() };
    const liveness = await handleRequest(
      announceRequest(await signedBody(id, { reachable: false, addr: null }), {
        "cf-connecting-ip": "198.51.100.7",
      }),
      env,
      NOW,
    );
    expect(await liveness.json()).toEqual({
      ok: true,
      stored: false,
      ip: "198.51.100.7",
    });
    const stored = await handleRequest(
      announceRequest(await signedBody(id), { "cf-connecting-ip": "198.51.100.7" }),
      env,
      NOW,
    );
    expect(await stored.json()).toEqual({
      ok: true,
      stored: true,
      ip: "198.51.100.7",
    });
    // A malformed header value is never echoed back.
    const junk = await handleRequest(
      announceRequest(await signedBody(id), { "cf-connecting-ip": "not an ip; <script>" }),
      env,
      NOW,
    );
    expect((await junk.json()).ip).toBeNull();
  });

  test("forged or stale announces write no KV keys at all (no rl: counter, no gw:)", async () => {
    const victim = await makeIdentity();
    const attacker = await makeIdentity();
    const kv = fakeKv();
    const env = { ENTEI_GW_KV: kv };

    // `sig` is made by the attacker's key over a payload naming the attacker
    // as nodeId, while the body claims the victim's nodeId/pubkeyHex — the
    // signature neither verifies under the victim's key nor matches the
    // claimed nodeId/payload → invalid signature.
    const forged = await signedBody(attacker, {
      nodeId: victim.pubkeyHex,
      pubkeyHex: victim.pubkeyHex,
    });
    forged.sig = await attacker.sign("192.168.100.46:33702", NOW);
    const forgedRes = await handleRequest(announceRequest(forged), env, NOW);
    expect(forgedRes.status).toBe(400);
    expect((await forgedRes.json()).error).toBe("invalid signature");

    // Stale signature outside the freshness window.
    const stale = await signedBody(victim, { ts: NOW - TTL_SECONDS * 1000 - 1 });
    const staleRes = await handleRequest(announceRequest(stale), env, NOW);
    expect(staleRes.status).toBe(400);

    // Malformed body.
    const badJson = new Request("https://entei-fnaddress.gorakudo.org/announce", {
      method: "POST",
      body: "{not json",
    });
    expect((await handleRequest(badJson, env, NOW)).status).toBe(400);

    // A forged flood never touches KV: no rl:<ip> counter, no gw: entry.
    expect([...kv.store.keys()]).toEqual([]);
  });

  test("an unsigned or forged entry is rejected and cannot overwrite another node", async () => {
    const victim = await makeIdentity();
    const attacker = await makeIdentity();
    const kv = fakeKv();
    const env = { ENTEI_GW_KV: kv };

    // Victim registers.
    const victimSigned = await signedBody(victim);
    expect(
      (await handleRequest(announceRequest(victimSigned), env, NOW)).status,
    ).toBe(200);

    // Attacker announces the victim's nodeId with the victim's pubkey but
    // their own address and a signature made with the attacker's key.
    const forged = await signedBody(attacker, {
      nodeId: victim.pubkeyHex,
      pubkeyHex: victim.pubkeyHex,
    });
    forged.sig = await attacker.sign("192.168.100.46:33702", NOW);
    const forgedRes = await handleRequest(announceRequest(forged), env, NOW + 1);
    expect(forgedRes.status).toBe(400);
    expect((await forgedRes.json()).error).toBe("invalid signature");

    // Attacker swaps their own pubkey but keeps victim's nodeId → nodeId mismatch.
    const mismatch = await signedBody(attacker, { nodeId: victim.pubkeyHex });
    expect((await handleRequest(announceRequest(mismatch), env, NOW + 2)).status).toBe(400);

    // Victim's entry is untouched.
    const body = await (await handleRequest(getGateways(), env, NOW + 3)).json();
    expect(body.gateways).toEqual([
      {
        addr: "192.168.100.46:33702",
        pubkeyHex: victim.pubkeyHex,
        lastSeen: NOW,
        ts: victimSigned.ts,
        sig: victimSigned.sig,
      },
    ]);
  });

  test("a signature outside the TTL freshness window is refused (no replay)", async () => {
    const id = await makeIdentity();
    const env = { ENTEI_GW_KV: fakeKv() };
    const stale = await signedBody(id, { ts: NOW - TTL_SECONDS * 1000 - 1 });
    const res = await handleRequest(announceRequest(stale), env, NOW);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("freshness");
  });

  test("entries older than the TTL are dropped", async () => {
    const id = await makeIdentity();
    const env = { ENTEI_GW_KV: fakeKv() };
    await handleRequest(announceRequest(await signedBody(id)), env, NOW);
    const before = await (
      await handleRequest(getGateways(), env, NOW + TTL_SECONDS * 1000)
    ).json();
    expect(before.gateways).toHaveLength(1);
    const after = await (
      await handleRequest(getGateways(), env, NOW + TTL_SECONDS * 1000 + 1)
    ).json();
    expect(after.gateways).toEqual([]);
  });

  test("sorts by lastSeen descending and caps at MAX_GATEWAYS", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    const total = MAX_GATEWAYS + 5;
    for (let i = 0; i < total; i++) {
      const id = await makeIdentity();
      await handleRequest(
        announceRequest(
          await signedBody(id, {
            addr: `10.0.0.${i + 1}:33702`,
            ts: NOW + i,
          }),
          // Distinct IPs so the per-IP rate limit does not cap the fill here.
          { "cf-connecting-ip": `198.51.100.${i + 1}` },
        ),
        env,
        NOW + i,
      );
    }
    const body = await (await handleRequest(getGateways(), env, NOW + 100)).json();
    expect(body.gateways).toHaveLength(MAX_GATEWAYS);
    expect(body.gateways[0].lastSeen).toBe(NOW + total - 1);
    expect(body.gateways[0].addr).toBe(`10.0.0.${total}:33702`);
    for (let i = 1; i < body.gateways.length; i++) {
      expect(body.gateways[i - 1].lastSeen).toBeGreaterThanOrEqual(body.gateways[i].lastSeen);
    }
  });

  test("GET /gateways pages through KV list cursors and stops at MAX_LIST_PAGES", async () => {
    const kv = fakeKv({ pageSize: 2 });
    const env = { ENTEI_GW_KV: kv };
    // 5 entries → 3 pages of 2/2/1.
    for (let i = 0; i < 5; i++) {
      const id = await makeIdentity();
      await handleRequest(
        announceRequest(
          await signedBody(id, { addr: `10.1.0.${i + 1}:33702`, ts: NOW + i }),
          { "cf-connecting-ip": `198.51.101.${i + 1}` },
        ),
        env,
        NOW + i,
      );
    }
    const before = kv.listCalls;
    const body = await (await handleRequest(getGateways(), env, NOW + 10)).json();
    expect(body.gateways).toHaveLength(5);
    expect(kv.listCalls - before).toBe(3);

    // A KV that never completes keeps going for at most MAX_LIST_PAGES pages.
    let calls = 0;
    const endless = {
      async list() {
        calls++;
        return { keys: [], list_complete: false, cursor: `c${calls}` };
      },
    };
    const limited = await (
      await handleRequest(getGateways(), { ENTEI_GW_KV: endless }, NOW)
    ).json();
    expect(limited.gateways).toEqual([]);
    expect(calls).toBe(MAX_LIST_PAGES);
  });

  test("malformed JSON, oversized body and invalid fields return 4xx", async () => {
    const id = await makeIdentity();
    const env = { ENTEI_GW_KV: fakeKv() };
    const badJson = new Request("https://entei-fnaddress.gorakudo.org/announce", {
      method: "POST",
      body: "{not json",
    });
    expect((await handleRequest(badJson, env, NOW)).status).toBe(400);

    // Declared Content-Length over the limit → 413 without reading the body.
    const huge = await signedBody(id);
    huge.padding = "x".repeat(3000);
    expect((await handleRequest(announceRequest(huge), env, NOW)).status).toBe(413);

    // No Content-Length (streamed body) over the limit → 413 while reading.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("x".repeat(4096)));
        controller.close();
      },
    });
    const streamed = new Request("https://entei-fnaddress.gorakudo.org/announce", {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    expect((await handleRequest(streamed, env, NOW)).status).toBe(413);

    expect(
      (
        await handleRequest(
          announceRequest(await signedBody(id, { addr: "bad addr" })),
          env,
          NOW,
        )
      ).status,
    ).toBe(400);
  });

  test("rate limit returns 429 after RATE_LIMIT_PER_WINDOW verified requests", async () => {
    const id = await makeIdentity();
    const kv = fakeKv();
    const env = { ENTEI_GW_KV: kv };
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    const body = await signedBody(id);
    // The counter uses the 5-minute window TTL.
    const puts = [];
    const origPut = kv.put.bind(kv);
    kv.put = async (key, value) => {
      if (key.startsWith("rl:")) puts.push(key);
      return origPut(key, value);
    };
    for (let i = 0; i < RATE_LIMIT_PER_WINDOW; i++) {
      const res = await handleRequest(announceRequest(body, headers), env, NOW);
      expect(res.status).toBe(200);
    }
    const limited = await handleRequest(announceRequest(body, headers), env, NOW);
    expect(limited.status).toBe(429);
    expect(puts.length).toBe(RATE_LIMIT_PER_WINDOW);
    expect([...kv.store.keys()]).toContain("rl:203.0.113.9");
    // A different IP is unaffected.
    const other = await handleRequest(
      announceRequest(body, { "cf-connecting-ip": "203.0.113.10" }),
      env,
      NOW,
    );
    expect(other.status).toBe(200);
    expect(RATE_WINDOW_SECONDS).toBe(300);
  });
});

describe("other routes", () => {
  test("GET /health", async () => {
    const res = await handleRequest(
      new Request("https://entei-fnaddress.gorakudo.org/health"),
      {},
      NOW,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("OPTIONS carries CORS headers", async () => {
    const res = await handleRequest(
      new Request("https://entei-fnaddress.gorakudo.org/announce", { method: "OPTIONS" }),
      {},
      NOW,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });

  test("unknown route returns 404", async () => {
    const res = await handleRequest(
      new Request("https://entei-fnaddress.gorakudo.org/nope"),
      {},
      NOW,
    );
    expect(res.status).toBe(404);
  });

  test("missing KV binding fails open for reads and reports 503 for writes", async () => {
    expect(
      (await (await handleRequest(getGateways(), {}, NOW)).json()).gateways,
    ).toEqual([]);
    const id = await makeIdentity();
    const res = await handleRequest(announceRequest(await signedBody(id)), {}, NOW);
    expect(res.status).toBe(503);
  });
});
