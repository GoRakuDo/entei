import { describe, expect, test } from "bun:test";
import {
  handleRequest,
  isValidAddr,
  MAX_GATEWAYS,
  RATE_LIMIT_PER_MINUTE,
  TTL_SECONDS,
  validateAnnounce,
} from "../src/index.js";

const PUBKEY = "389fba7964891209af885e0cf4a12de10a6119052b81a85c1a3a7de18c97c75d";
const PUBKEY2 = "a".repeat(64);

/** Minimal in-memory KV matching the Worker binding surface used by the code. */
function fakeKv() {
  const store = new Map();
  return {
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
    async list({ prefix = "" } = {}) {
      return {
        keys: [...store.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((name) => ({ name })),
      };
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

function validBody(overrides = {}) {
  return {
    nodeId: "node-kasou-1",
    addr: "192.168.100.46:33702",
    pubkeyHex: PUBKEY,
    reachable: true,
    ts: NOW,
    sig: null,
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

  test("reachable=true requires addr and pubkeyHex", () => {
    expect(validateAnnounce(validBody({ addr: null })).ok).toBe(false);
    expect(validateAnnounce(validBody({ pubkeyHex: null })).ok).toBe(false);
    expect(validateAnnounce(validBody({ pubkeyHex: "abc" })).ok).toBe(false);
  });

  test("reachable=false is liveness only and needs no addr", () => {
    const result = validateAnnounce(
      validBody({ reachable: false, addr: null, pubkeyHex: null }),
    );
    expect(result.ok).toBe(true);
    expect(result.record.addr).toBeNull();
    expect(result.record.pubkeyHex).toBeNull();
  });

  test("rejects bad nodeId, ts, sig and non-object bodies", () => {
    expect(validateAnnounce(null).ok).toBe(false);
    expect(validateAnnounce([]).ok).toBe(false);
    expect(validateAnnounce(validBody({ nodeId: "" })).ok).toBe(false);
    expect(validateAnnounce(validBody({ nodeId: "a b" })).ok).toBe(false);
    expect(validateAnnounce(validBody({ nodeId: "x".repeat(129) })).ok).toBe(false);
    expect(validateAnnounce(validBody({ ts: "now" })).ok).toBe(false);
    expect(validateAnnounce(validBody({ ts: -1 })).ok).toBe(false);
    expect(validateAnnounce(validBody({ sig: "zz" })).ok).toBe(false);
    expect(validateAnnounce(validBody({ reachable: "yes" })).ok).toBe(false);
  });
});

describe("announce → gateways", () => {
  test("reachable announce shows up in /gateways", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    const res = await handleRequest(announceRequest(validBody()), env, NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stored: true });

    const listRes = await handleRequest(getGateways(), env, NOW + 1000);
    const body = await listRes.json();
    expect(body.gateways).toEqual([
      { addr: "192.168.100.46:33702", pubkeyHex: PUBKEY, lastSeen: NOW },
    ]);
    expect(body.updatedAt).toBe(NOW + 1000);
    expect(listRes.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("reachable=false is stored as liveness only and never listed", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    const res = await handleRequest(
      announceRequest(validBody({ reachable: false, addr: null, pubkeyHex: null })),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    const body = await (await handleRequest(getGateways(), env, NOW)).json();
    expect(body.gateways).toEqual([]);
  });

  test("a node that stops being reachable disappears from the list", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    await handleRequest(announceRequest(validBody()), env, NOW);
    await handleRequest(
      announceRequest(validBody({ reachable: false, addr: null, pubkeyHex: null })),
      env,
      NOW + 1,
    );
    const body = await (await handleRequest(getGateways(), env, NOW + 2)).json();
    expect(body.gateways).toEqual([]);
  });

  test("entries older than the TTL are dropped", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    await handleRequest(announceRequest(validBody()), env, NOW);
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
    for (let i = 0; i < MAX_GATEWAYS + 5; i++) {
      await handleRequest(
        announceRequest(
          validBody({
            nodeId: `node-${i}`,
            addr: `10.0.0.${i + 1}:33702`,
            pubkeyHex: PUBKEY2,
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
    expect(body.gateways[0].lastSeen).toBe(NOW + MAX_GATEWAYS + 4);
    expect(body.gateways[0].addr).toBe(`10.0.0.${MAX_GATEWAYS + 5}:33702`);
    for (let i = 1; i < body.gateways.length; i++) {
      expect(body.gateways[i - 1].lastSeen).toBeGreaterThanOrEqual(body.gateways[i].lastSeen);
    }
  });

  test("malformed JSON, oversized body and invalid fields return 4xx", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    const badJson = new Request("https://entei-fnaddress.gorakudo.org/announce", {
      method: "POST",
      body: "{not json",
    });
    expect((await handleRequest(badJson, env, NOW)).status).toBe(400);

    const huge = announceRequest(validBody({ nodeId: "x".repeat(3000) }));
    expect((await handleRequest(huge, env, NOW)).status).toBe(413);

    expect(
      (await handleRequest(announceRequest(validBody({ addr: "bad addr" })), env, NOW)).status,
    ).toBe(400);
  });

  test("rate limit returns 429 after RATE_LIMIT_PER_MINUTE requests", async () => {
    const env = { ENTEI_GW_KV: fakeKv() };
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) {
      const res = await handleRequest(announceRequest(validBody(), headers), env, NOW);
      expect(res.status).toBe(200);
    }
    const limited = await handleRequest(announceRequest(validBody(), headers), env, NOW);
    expect(limited.status).toBe(429);
    // A different IP is unaffected.
    const other = await handleRequest(
      announceRequest(validBody(), { "cf-connecting-ip": "203.0.113.10" }),
      env,
      NOW,
    );
    expect(other.status).toBe(200);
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
    const res = await handleRequest(announceRequest(validBody()), {}, NOW);
    expect(res.status).toBe(503);
  });
});
