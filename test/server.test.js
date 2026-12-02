const assert = require("node:assert/strict");
const http = require("node:http");
const { after, before, test } = require("node:test");

const { AdapterRegistry } = require("../dist/main/adapters/registry.js");
const { FakeAdapter } = require("../dist/main/adapters/fake.js");
const { LocalHttpServer } = require("../dist/main/http-server.js");
const { Logger } = require("../dist/main/logger.js");
const { PairingManager } = require("../dist/main/pairing.js");

const ORIGIN = "https://app.test";
const API_BASE = "https://api.test";

class MemoryStore {
  constructor() {
    this.creds = null;
  }
  get() {
    return this.creds;
  }
  isPaired() {
    return this.creds !== null;
  }
  save(creds) {
    this.creds = creds;
  }
  clear() {
    this.creds = null;
  }
}

let server;
let port;
let pairing;
let store;
let calls;
let pairingCode;

before(async () => {
  pairing = new PairingManager();
  pairingCode = pairing.info().code;
  store = new MemoryStore();
  calls = [];
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter());
  const runner = {
    busy: 0,
    queued: 0,
    enqueue(jobId, claimToken) {
      calls.push({ jobId, claimToken });
      return { accepted: true, duplicate: false };
    },
  };
  server = new LocalHttpServer({
    store,
    pairing,
    registry,
    runner,
    logger: new Logger(null),
  });
  port = await server.start(0);
});

after(async () => {
  await server.stop();
});

function url(path) {
  return `http://127.0.0.1:${port}${path}`;
}

test("health/models are discoverable before pairing", async () => {
  const health = await fetch(url("/v1/health"), {
    headers: { Origin: ORIGIN },
  });
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.protocol, "local-model-bridge");
  assert.equal(body.paired, false);
  assert.equal(health.headers.get("access-control-allow-origin"), ORIGIN);

  const models = await fetch(url("/v1/models"), {
    headers: { Origin: ORIGIN },
  });
  assert.equal(models.status, 200);
  const list = (await models.json()).models;
  assert.equal(list.length, 1);
  assert.equal(list[0].code, "local:fake:video");
});

test("pair rejects a wrong code without consuming it", async () => {
  const response = await fetch(url("/v1/pair"), {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: "dev-1",
      device_secret: "secret-1",
      pairing_code: "WRONG999",
      platform_origin: ORIGIN,
      api_base_url: API_BASE,
    }),
  });
  assert.equal(response.status, 401);
});

test("pair succeeds with the displayed code", async () => {
  const response = await fetch(url("/v1/pair"), {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: "dev-1",
      device_secret: "secret-1",
      pairing_code: pairingCode,
      platform_origin: ORIGIN,
      api_base_url: API_BASE,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(store.isPaired(), true);
  assert.equal(store.get().platform_origin, ORIGIN);
  assert.equal(store.get().device_id, "dev-1");
});

test("paired bridge only answers the paired origin", async () => {
  const ok = await fetch(url("/v1/health"), { headers: { Origin: ORIGIN } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).paired, true);

  const denied = await fetch(url("/v1/health"), {
    headers: { Origin: "https://evil.test" },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("generations accepts matching origin and enqueues", async () => {
  const response = await fetch(url("/v1/generations"), {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      job_id: "11111111-1111-1111-1111-111111111111",
      claim_token: "claim-token-123",
    }),
  });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.accepted, true);
  assert.deepEqual(calls.at(-1), {
    jobId: "11111111-1111-1111-1111-111111111111",
    claimToken: "claim-token-123",
  });
});

test("generations rejects a foreign origin", async () => {
  const response = await fetch(url("/v1/generations"), {
    method: "POST",
    headers: { Origin: "https://evil.test", "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: "x", claim_token: "y" }),
  });
  assert.equal(response.status, 403);
});

test("CORS preflight answers with private-network header", async () => {
  const response = await fetch(url("/v1/generations"), {
    method: "OPTIONS",
    headers: {
      Origin: ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(
    response.headers.get("access-control-allow-private-network"),
    "true",
  );
});

test("non-loopback Host is rejected (DNS rebinding guard)", async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/health",
        method: "GET",
        headers: { Host: "evil.test", Origin: ORIGIN },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});

test("pair rejects a plaintext http api_base_url", async () => {
  const response = await fetch(url("/v1/pair"), {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: "dev-2",
      device_secret: "secret-2",
      pairing_code: "WRONG999",
      platform_origin: ORIGIN,
      api_base_url: "http://api.example.com",
    }),
  });
  assert.equal(response.status, 400);
});

test("pairing code rotates after repeated wrong attempts", () => {
  const manager = new PairingManager();
  const first = manager.info().code;
  for (let i = 0; i < 10; i += 1) manager.verify("WRONG");
  assert.notEqual(manager.info().code, first);
});
