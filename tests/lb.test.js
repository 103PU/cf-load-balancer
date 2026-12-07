import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import worker from "../src/index.js";
import { parseRetryAfter, resetLoadBalancerState } from "../src/lb.js";

let clock;
let internetCalls;
let logs;
let originalFetch;
let originalLog;

beforeEach(() => {
  clock = 1_000_000;
  resetLoadBalancerState({ now: () => clock });

  internetCalls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    internetCalls.push(input);
    throw new Error("LB mode must not use the public Internet");
  };

  logs = [];
  originalLog = console.log;
  console.log = (line) => logs.push(JSON.parse(line));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  assert.deepEqual(internetCalls, []);
});

function upstream(name, responder) {
  const calls = [];

  return {
    calls,
    binding: {
      async fetch(request) {
        calls.push(request);
        return responder ? responder(request, calls.length) : new Response(name);
      }
    }
  };
}

function lbEnv(upstreams, vars = {}) {
  const env = { ...vars };

  for (const [name, entry] of Object.entries(upstreams)) {
    env[`LB_UPSTREAM_${name}`] = entry.binding;
  }

  return env;
}

async function hit(env, path = "/", init = {}) {
  return worker.fetch(new Request(`https://lb.example${path}`, init), env);
}

async function sequence(env, count) {
  const names = [];

  for (let i = 0; i < count; i += 1) {
    names.push(await (await hit(env)).text());
  }

  return names;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("equal weights alternate evenly across upstreams", async () => {
  const env = lbEnv({ BLUE: upstream("BLUE"), GREEN: upstream("GREEN") });

  assert.deepEqual(await sequence(env, 6), ["BLUE", "GREEN", "BLUE", "GREEN", "BLUE", "GREEN"]);
});

test("weights are honoured with smooth interleaving", async () => {
  const env = lbEnv(
    { BLUE: upstream("BLUE"), GREEN: upstream("GREEN") },
    { LB_UPSTREAM_WEIGHTS: "BLUE=3, GREEN=1" }
  );

  assert.deepEqual(await sequence(env, 8), [
    "BLUE", "BLUE", "GREEN", "BLUE",
    "BLUE", "BLUE", "GREEN", "BLUE"
  ]);
});

test("weight 0 drains an upstream", async () => {
  const green = upstream("GREEN");
  const env = lbEnv({ BLUE: upstream("BLUE"), GREEN: green }, { LB_UPSTREAM_WEIGHTS: "green=0" });

  assert.deepEqual(await sequence(env, 4), ["BLUE", "BLUE", "BLUE", "BLUE"]);
  assert.equal(green.calls.length, 0);
});

test("all upstreams drained returns 503 without calling anything", async () => {
  const blue = upstream("BLUE");
  const env = lbEnv({ BLUE: blue }, { LB_UPSTREAM_WEIGHTS: "BLUE=0" });
  const response = await hit(env);

  assert.equal(response.status, 503);
  assert.equal(blue.calls.length, 0);
});

test("GET fails over when an upstream throws", async () => {
  const blue = upstream("BLUE", () => {
    throw new Error("isolate crashed");
  });
  const green = upstream("GREEN");
  const response = await hit(lbEnv({ BLUE: blue, GREEN: green }, { LB_DEBUG: "1" }));

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "GREEN");
  assert.equal(response.headers.get("X-LB-Upstream"), "GREEN");
  assert.equal(response.headers.get("X-LB-Attempts"), "2");
  assert.deepEqual(logs, [
    { source: "lb", evt: "circuit_open", upstream: "BLUE", reason: "error", attempt: 1 }
  ]);
});

test("GET fails over on 503 and releases the discarded body", async () => {
  let cancelled = false;
  const blue = upstream(
    "BLUE",
    () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 })
  );
  const response = await hit(lbEnv({ BLUE: blue, GREEN: upstream("GREEN") }));

  assert.equal(await response.text(), "GREEN");
  await flush();
  assert.equal(cancelled, true);
});

test("app-level 500 and 429 are passed through without failover", async () => {
  const blue = upstream("BLUE", (_request, n) => new Response("app", { status: n === 1 ? 500 : 429 }));
  const green = upstream("GREEN");
  const env = lbEnv({ BLUE: blue, GREEN: green }, { LB_UPSTREAM_WEIGHTS: "GREEN=0" });

  assert.equal((await hit(env)).status, 500);
  assert.equal((await hit(env)).status, 429);
  assert.equal(green.calls.length, 0);
});

test("GET fails over after the per-attempt timeout and aborts the slow call", async () => {
  const blue = upstream(
    "BLUE",
    (request) =>
      new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      })
  );
  const response = await hit(lbEnv({ BLUE: blue, GREEN: upstream("GREEN") }, { LB_TIMEOUT_MS: "20" }));

  assert.equal(await response.text(), "GREEN");
  assert.equal(blue.calls[0].signal.aborted, true);
});

test("timeout on the last attempt returns 504", async () => {
  const blue = upstream("BLUE", () => new Promise(() => {}));
  const response = await hit(lbEnv({ BLUE: blue }, { LB_TIMEOUT_MS: "10" }));

  assert.equal(response.status, 504);
});

test("POST is never retried", async () => {
  const blue = upstream("BLUE", () => new Response("busy", { status: 503 }));
  const green = upstream("GREEN");
  const env = lbEnv({ BLUE: blue, GREEN: green });
  const response = await hit(env, "/orders", { method: "POST", body: '{"id":1}' });

  assert.equal(response.status, 503);
  assert.equal(blue.calls.length + green.calls.length, 1);
  assert.equal(await blue.calls[0].text(), '{"id":1}');
});

test("POST that throws returns 502 after a single attempt", async () => {
  const blue = upstream("BLUE", () => {
    throw new Error("boom");
  });
  const green = upstream("GREEN");
  const response = await hit(lbEnv({ BLUE: blue, GREEN: green }), "/", { method: "POST", body: "x" });

  assert.equal(response.status, 502);
  assert.equal(green.calls.length, 0);
});

test("circuit breaker skips a failed upstream during cooldown, then recovers", async () => {
  const blue = upstream("BLUE", (_request, n) =>
    n === 1 ? new Response("down", { status: 503 }) : new Response("BLUE")
  );
  const green = upstream("GREEN");
  const env = lbEnv({ BLUE: blue, GREEN: green });

  assert.deepEqual(await sequence(env, 4), ["GREEN", "GREEN", "GREEN", "GREEN"]);
  assert.equal(blue.calls.length, 1);

  clock += 30_001;

  assert.ok((await sequence(env, 2)).includes("BLUE"));
});

test("Retry-After extends the circuit beyond the default cooldown", async () => {
  const blue = upstream("BLUE", (_request, n) =>
    n === 1
      ? new Response("slow down", { status: 503, headers: { "Retry-After": "60" } })
      : new Response("BLUE")
  );
  const env = lbEnv({ BLUE: blue, GREEN: upstream("GREEN") });

  await hit(env);
  clock += 30_001;
  assert.deepEqual(await sequence(env, 3), ["GREEN", "GREEN", "GREEN"]);

  clock += 30_000;
  assert.ok((await sequence(env, 2)).includes("BLUE"));
});

test("when every circuit is open the LB still tries and fails cleanly", async () => {
  const failing = () => {
    throw new Error("internal secret detail");
  };
  const blue = upstream("BLUE", failing);
  const green = upstream("GREEN", failing);
  const env = lbEnv({ BLUE: blue, GREEN: green });

  const first = await hit(env);
  const second = await hit(env);

  assert.equal(first.status, 502);
  assert.equal(second.status, 502);
  assert.equal((await second.text()).includes("secret"), false);
  assert.equal(blue.calls.length + green.calls.length, 4);
});

test("LB_MAX_ATTEMPTS caps failover attempts", async () => {
  const failing = () => new Response("down", { status: 502 });
  const a = upstream("A", failing);
  const b = upstream("B", failing);
  const c = upstream("C", failing);
  const response = await hit(lbEnv({ A: a, B: b, C: c }, { LB_MAX_ATTEMPTS: "2" }));

  assert.equal(response.status, 502);
  assert.equal(a.calls.length + b.calls.length + c.calls.length, 2);
});

test("request URL, app auth and trusted client IP reach the upstream", async () => {
  const blue = upstream("BLUE", () =>
    new Response("ok", { headers: { "Set-Cookie": "sid=1; Path=/", "X-App": "yes" } })
  );
  const response = await hit(lbEnv({ BLUE: blue }), "/api/items?page=2", {
    headers: {
      Authorization: "Bearer app-user-token",
      "cf-connecting-ip": "203.0.113.9",
      "x-forwarded-for": "6.6.6.6",
      "x-real-ip": "6.6.6.6",
      "x-lb-key": "should-not-leak"
    }
  });
  const forwarded = blue.calls[0];

  assert.equal(forwarded.url, "https://lb.example/api/items?page=2");
  assert.equal(forwarded.headers.get("authorization"), "Bearer app-user-token");
  assert.equal(forwarded.headers.get("cf-connecting-ip"), "203.0.113.9");
  assert.equal(forwarded.headers.get("x-forwarded-for"), "203.0.113.9");
  assert.equal(forwarded.headers.get("x-forwarded-host"), "lb.example");
  assert.equal(forwarded.headers.get("x-forwarded-proto"), "https");
  assert.equal(forwarded.headers.has("x-real-ip"), false);
  assert.equal(forwarded.headers.has("x-lb-key"), false);
  assert.equal(response.headers.get("X-App"), "yes");
  assert.equal(response.headers.get("Set-Cookie"), "sid=1; Path=/");
});

test("response bodies stream through without buffering", async () => {
  let streamController;
  const blue = upstream(
    "BLUE",
    () => new Response(new ReadableStream({ start(controller) { streamController = controller; } }))
  );
  const response = await hit(lbEnv({ BLUE: blue }));
  const reader = response.body.getReader();

  streamController.enqueue(new TextEncoder().encode("chunk-1"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "chunk-1");

  streamController.close();
  assert.equal((await reader.read()).done, true);
});

test("304 responses pass through without a body", async () => {
  const blue = upstream("BLUE", () => new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
  const response = await hit(lbEnv({ BLUE: blue }));

  assert.equal(response.status, 304);
  assert.equal(response.headers.get("ETag"), '"v1"');
});

test("WebSocket upgrades keep Upgrade headers, are not retried and pass through as-is", async () => {
  const socketResponse = { status: 101, webSocket: {}, headers: new Headers() };
  const blue = upstream("BLUE", () => socketResponse);
  const green = upstream("GREEN");
  const response = await hit(lbEnv({ BLUE: blue, GREEN: green }), "/ws", {
    headers: { Upgrade: "websocket", Connection: "Upgrade" }
  });

  assert.equal(response, socketResponse);
  assert.equal(blue.calls[0].headers.get("upgrade"), "websocket");
  assert.equal(green.calls.length, 0);
});

test("default CORS is added only when the upstream sets none, using strict allowlist", async () => {
  const plain = await hit(lbEnv({ BLUE: upstream("BLUE") }), "/", {
    headers: { Origin: "https://evil.example" }
  });
  assert.equal(plain.headers.get("Access-Control-Allow-Origin"), "https://103pu.top");
  assert.equal(plain.headers.get("Vary"), "Origin");
  assert.equal(plain.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(plain.headers.get("X-Frame-Options"), "DENY");
  assert.match(plain.headers.get("Content-Security-Policy") ?? "", /default-src 'self'/);

  resetLoadBalancerState({ now: () => clock });
  const allowedOriginHit = await hit(lbEnv({ BLUE: upstream("BLUE") }), "/", {
    headers: { Origin: "https://www.103pu.top" }
  });
  assert.equal(allowedOriginHit.headers.get("Access-Control-Allow-Origin"), "https://www.103pu.top");

  resetLoadBalancerState({ now: () => clock });
  const own = upstream("BLUE", () =>
    new Response("ok", {
      headers: {
        "Access-Control-Allow-Origin": "https://app.example",
        "Access-Control-Allow-Credentials": "true",
        "Content-Security-Policy": "sandbox; default-src 'none'"
      }
    })
  );
  const response = await hit(lbEnv({ BLUE: own }));

  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://app.example");
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true");
  assert.equal(response.headers.get("Content-Security-Policy"), "sandbox; default-src 'none'");
});

test("CORS preflight is forwarded and falls back to the strict LB policy", async () => {
  const preflight = {
    method: "OPTIONS",
    headers: { "Access-Control-Request-Method": "POST", Origin: "https://evil.example" }
  };

  const silent = upstream("BLUE", () => new Response("not found", { status: 404 }));
  const fallback = await hit(lbEnv({ BLUE: silent }), "/api", preflight);
  assert.equal(fallback.status, 204);
  assert.equal(fallback.headers.get("Access-Control-Allow-Origin"), "https://103pu.top");
  assert.equal(silent.calls.length, 1);

  resetLoadBalancerState({ now: () => clock });
  const custom = upstream("BLUE", () =>
    new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "https://app.example" } })
  );
  const own = await hit(lbEnv({ BLUE: custom }), "/api", preflight);
  assert.equal(own.headers.get("Access-Control-Allow-Origin"), "https://app.example");
});

test("LB strips forged X-KLD-Edge-Secret and injects configured KLD_EDGE_SECRET to upstream", async () => {
  const blue = upstream("BLUE");
  const withoutSecretEnv = lbEnv({ BLUE: blue });
  await hit(withoutSecretEnv, "/api/health", {
    headers: { "X-KLD-Edge-Secret": "forged-secret" }
  });
  assert.equal(blue.calls[0].headers.has("x-kld-edge-secret"), false);

  resetLoadBalancerState({ now: () => clock });
  const withSecretEnv = lbEnv({ BLUE: blue }, { KLD_EDGE_SECRET: "real-edge-secret" });
  await hit(withSecretEnv, "/api/payos/webhook", {
    method: "POST",
    headers: { "X-KLD-Edge-Secret": "forged-secret" },
    body: '{"code":"00"}'
  });
  assert.equal(blue.calls[1].headers.get("x-kld-edge-secret"), "real-edge-secret");

  const propfindRes = await hit(withSecretEnv, "/api/health", { method: "PROPFIND" });
  assert.equal(propfindRes.status, 405);
  assert.equal(blue.calls.length, 2);

  resetLoadBalancerState({ now: () => clock });
  let storeReads = 0;
  const storeBinding = {
    async get() {
      storeReads += 1;
      return "shared-secrets-store-token";
    }
  };
  const withStoreEnv = lbEnv({ BLUE: blue }, { KLD_EDGE_SECRET_STORE: storeBinding });
  await hit(withStoreEnv, "/api/health", { headers: { "X-KLD-Edge-Secret": "forged" } });
  await hit(withStoreEnv, "/api/health");
  assert.equal(blue.calls[2].headers.get("x-kld-edge-secret"), "shared-secrets-store-token");
  assert.equal(blue.calls[3].headers.get("x-kld-edge-secret"), "shared-secrets-store-token");
  assert.equal(storeReads, 1, "Secrets Store binding must cache resolved secret in Isolate RAM");
});

test("debug headers and status endpoint only exist with LB_DEBUG", async () => {
  const blue = upstream("BLUE");
  const quiet = await hit(lbEnv({ BLUE: blue }));
  assert.equal(quiet.headers.has("X-LB-Upstream"), false);

  const forwardedStatus = await hit(lbEnv({ BLUE: blue }), "/__lb/status");
  assert.equal(await forwardedStatus.text(), "BLUE");

  const debugEnv = lbEnv({ BLUE: blue, GREEN: upstream("GREEN") }, { LB_DEBUG: "true" });
  const callsBefore = blue.calls.length;
  const status = await hit(debugEnv, "/__lb/status");
  const body = await status.json();

  assert.equal(blue.calls.length, callsBefore);
  assert.equal(body.scope, "isolate");
  assert.deepEqual(body.upstreams.map((u) => u.name), ["BLUE", "GREEN"]);
  assert.equal(body.upstreams[0].circuitOpen, false);
});

test("LB_REQUIRE_AUTH guards the LB with X-LB-Key", async () => {
  const blue = upstream("BLUE");
  const env = lbEnv({ BLUE: blue }, { LB_REQUIRE_AUTH: "1", PROXY_SECRET_KEY: "lb-secret" });

  assert.equal((await hit(env)).status, 401);
  assert.equal((await hit(env, "/", { headers: { "X-LB-Key": "wrong" } })).status, 401);
  assert.equal(
    (await hit(env, "/", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET" } })).status,
    204
  );
  assert.equal(blue.calls.length, 0);

  const ok = await hit(env, "/", { headers: { "X-LB-Key": "lb-secret" } });
  assert.equal(ok.status, 200);
  assert.equal(blue.calls[0].headers.has("x-lb-key"), false);
});

test("LB_REQUIRE_AUTH without a secret fails closed", async () => {
  const blue = upstream("BLUE");
  const response = await hit(lbEnv({ BLUE: blue }, { LB_REQUIRE_AUTH: "1" }), "/", {
    headers: { "X-LB-Key": "" }
  });

  assert.equal(response.status, 500);
  assert.equal(blue.calls.length, 0);
});

test("?url= belongs to the app when upstreams exist; X-Target-Url still selects direct proxy", async () => {
  const blue = upstream("BLUE");
  const env = lbEnv({ BLUE: blue }, { PROXY_SECRET_KEY: "proxy-secret" });

  const app = await hit(env, "/login?url=%2Fdashboard");
  assert.equal(app.status, 200);
  assert.equal(blue.calls[0].url, "https://lb.example/login?url=%2Fdashboard");

  const direct = await hit(env, "/", { headers: { "X-Target-Url": "https://api.example.com" } });
  assert.equal(direct.status, 401);
  assert.equal(blue.calls.length, 1);
});

test("parseRetryAfter handles seconds, HTTP dates, garbage and caps", () => {
  const now = Date.parse("2026-11-07T00:00:00Z");

  assert.equal(parseRetryAfter("120", now), 120_000);
  assert.equal(parseRetryAfter("Sat, 07 Nov 2026 00:00:30 GMT", now), 30_000);
  assert.equal(parseRetryAfter("soon", now), 0);
  assert.equal(parseRetryAfter(null, now), 0);
  assert.equal(parseRetryAfter("99999", now), 300_000);
});
