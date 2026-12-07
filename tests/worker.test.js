import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

const env = {
  PROXY_SECRET_KEY: "proxy-secret",
  PROXY_ALLOWED_HOSTS: "api.example.com,api.henrikdev.xyz,*.a.pvp.net"
};
const AUTH = { Authorization: "Bearer proxy-secret" };

async function withMockFetch(fn, responder) {
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    calls.push(request);

    if (responder) {
      return responder(request);
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Upstream": "yes" }
    });
  };

  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("direct proxy mode still requires bearer auth", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com"),
      env
    );

    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });
});

test("direct proxy mode rejects a wrong bearer key", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", {
        headers: { Authorization: "Bearer proxy-secreX" }
      }),
      env
    );

    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });
});

test("direct proxy mode strips proxy Authorization before forwarding", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", { headers: AUTH }),
      env
    );

    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.has("Authorization"), false);
  });
});

test("direct proxy mode enforces strict allowlisted CORS and security headers", async () => {
  await withMockFetch(async () => {
    const evilOriginResponse = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", {
        headers: { ...AUTH, Origin: "https://evil.example" }
      }),
      env
    );

    assert.equal(evilOriginResponse.headers.get("Access-Control-Allow-Origin"), "https://103pu.top");
    assert.equal(evilOriginResponse.headers.get("Vary"), "Origin");
    assert.equal(evilOriginResponse.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(evilOriginResponse.headers.get("X-Frame-Options"), "DENY");
    assert.match(evilOriginResponse.headers.get("Strict-Transport-Security") ?? "", /max-age=31536000/);
    assert.equal(evilOriginResponse.headers.get("X-Upstream"), "yes");

    const allowedOriginResponse = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", {
        headers: { ...AUTH, Origin: "https://www.103pu.top" }
      }),
      env
    );
    assert.equal(allowedOriginResponse.headers.get("Access-Control-Allow-Origin"), "https://www.103pu.top");
  });
});

test("direct proxy mode strips Cloudflare and forwarded client identity headers", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/", {
        headers: {
          ...AUTH,
          "X-Target-Url": "https://api.example.com/v1/models",
          "cf-connecting-ip": "203.0.113.9",
          "cf-ipcountry": "VN",
          "x-forwarded-for": "203.0.113.9",
          "x-real-ip": "203.0.113.9"
        }
      }),
      env
    );

    assert.equal(response.status, 200);
    assert.equal(calls[0].url, "https://api.example.com/v1/models");
    assert.equal(calls[0].headers.has("x-target-url"), false);
    assert.equal(calls[0].headers.has("cf-connecting-ip"), false);
    assert.equal(calls[0].headers.has("cf-ipcountry"), false);
    assert.equal(calls[0].headers.has("x-forwarded-for"), false);
    assert.equal(calls[0].headers.has("x-real-ip"), false);
  });
});

test("direct proxy POST streams request body with duplex half", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/", {
        method: "POST",
        headers: {
          ...AUTH,
          "X-Target-Url": "https://api.example.com/v1/chat/completions",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ messages: [] })
      }),
      env
    );

    assert.equal(response.status, 200);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].duplex, "half");
    assert.equal(await calls[0].text(), '{"messages":[]}');
  });
});

test("direct proxy mode returns 502 without leaking internal error details", async () => {
  await withMockFetch(
    async () => {
      const response = await worker.fetch(
        new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", { headers: AUTH }),
        env
      );
      const body = await response.text();

      assert.equal(response.status, 502);
      assert.equal(body.includes("secret detail"), false);
    },
    () => {
      throw new Error("secret detail should not leak");
    }
  );
});

test("missing target URL without upstreams returns 400", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/", { headers: AUTH }),
      env
    );

    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  });
});

test("legacy relay headers no longer bypass auth", async () => {
  await withMockFetch(async (calls) => {
    const response = await worker.fetch(
      new Request("https://worker.example/", {
        headers: {
          "x-relay-target": "https://api.example.com",
          "x-relay-path": "/v1/models"
        }
      }),
      env
    );

    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });
});

test("direct proxy blocks SSRF vectors: http scheme, raw IPv4/IPv6, localhost, credentials, non-443 ports, and unallowed domains", async () => {
  const defaultEnv = { PROXY_SECRET_KEY: "proxy-secret" };
  const blockedTargets = [
    ["http://api.henrikdev.xyz/valorant/v1/account/a/b", 400],
    ["ftp://api.henrikdev.xyz/file", 400],
    ["https://user:pass@api.henrikdev.xyz/v1", 400],
    ["https://api.henrikdev.xyz@169.254.169.254/latest/meta-data", 400],
    ["https://169.254.169.254/latest/meta-data/", 403],
    ["https://127.0.0.1/admin", 403],
    ["https://2130706433/admin", 403],
    ["https://[::1]/admin", 403],
    ["https://localhost/admin", 403],
    ["https://sub.localhost/admin", 403],
    ["https://api.henrikdev.xyz:8443/v1", 403],
    ["https://api.henrikdev.xyz./v1", 403],
    ["https://evila.pvp.net/mmr", 403],
    ["https://a.pvp.net/mmr", 403],
    ["https://a.pvp.net.evil.com/mmr", 403],
    ["https://103pu.top/api/health", 403],
    ["https://keylicensedashboard.dungbd2005.workers.dev/api/health", 403],
    ["https://evil.example.org/steal", 403]
  ];

  await withMockFetch(async (calls) => {
    for (const [target, expectedStatus] of blockedTargets) {
      const res = await worker.fetch(
        new Request("https://worker.example/", {
          headers: { ...AUTH, "X-Target-Url": target }
        }),
        defaultEnv
      );
      assert.equal(res.status, expectedStatus, `Expected ${target} to fail with ${expectedStatus}, got ${res.status}`);
    }
    assert.equal(calls.length, 0, "Zero outbound fetch calls must occur for blocked SSRF targets");
  });
});

test("direct proxy allows Riot/Valorant/Henrik default allowlist including *.a.pvp.net subdomains and X-Target-Authorization", async () => {
  const defaultEnv = { PROXY_SECRET_KEY: "proxy-secret" };
  const allowedTargets = [
    "https://api.henrikdev.xyz/valorant/v3/mmr/ap/pc/Player/TAG",
    "https://valorant-api.com/v1/version",
    "https://media.valorant-api.com/maps/abc/splash.png",
    "https://auth.riotgames.com/userinfo",
    "https://entitlements.auth.riotgames.com/api/token/v1",
    "https://riot-geo.pas.si.riotgames.com/pas/v1/product/valorant",
    "https://pd.ap.a.pvp.net/mmr/v1/players/test",
    "https://glz-ap-1.ap.a.pvp.net/parties/v1/players/test"
  ];

  await withMockFetch(async (calls) => {
    for (const target of allowedTargets) {
      const res = await worker.fetch(
        new Request("https://worker.example/", {
          headers: {
            ...AUTH,
            "X-Target-Url": target,
            "X-Target-Authorization": "Bearer riot-session-token"
          }
        }),
        defaultEnv
      );
      assert.equal(res.status, 200, `Expected ${target} to pass allowlist`);
    }
    assert.equal(calls.length, allowedTargets.length);
    assert.equal(calls[0].headers.get("Authorization"), "Bearer riot-session-token");
    assert.equal(calls[0].headers.has("X-Target-Authorization"), false);
  });
});

test("direct proxy fails closed when PROXY_ALLOWED_HOSTS is explicitly empty", async () => {
  await withMockFetch(async (calls) => {
    const res = await worker.fetch(
      new Request("https://worker.example/", {
        headers: { ...AUTH, "X-Target-Url": "https://api.henrikdev.xyz/valorant/v1/version" }
      }),
      { PROXY_SECRET_KEY: "proxy-secret", PROXY_ALLOWED_HOSTS: "" }
    );
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  });
});

test("direct proxy uses redirect manual and never follows 3xx Open-Redirect SSRF", async () => {
  await withMockFetch(
    async (calls) => {
      const res = await worker.fetch(
        new Request("https://worker.example/", {
          headers: { ...AUTH, "X-Target-Url": "https://api.example.com/redirect" }
        }),
        env
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].redirect, "manual");
      assert.equal(res.status, 302);
    },
    () =>
      new Response("redirecting", {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data" }
      })
  );
});

test("direct proxy rejects non-standard HTTP methods with 405", async () => {
  await withMockFetch(async (calls) => {
    const res = await worker.fetch(
      new Request("https://worker.example/", {
        method: "PROPFIND",
        headers: { ...AUTH, "X-Target-Url": "https://api.example.com/v1" }
      }),
      env
    );
    assert.equal(res.status, 405);
    assert.equal(calls.length, 0);
  });
});
