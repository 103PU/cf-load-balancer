import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

const env = { PROXY_SECRET_KEY: "proxy-secret" };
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

test("direct proxy mode keeps browser CORS headers", async () => {
  await withMockFetch(async () => {
    const response = await worker.fetch(
      new Request("https://worker.example/?url=https%3A%2F%2Fapi.example.com", { headers: AUTH }),
      env
    );

    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(response.headers.get("X-Upstream"), "yes");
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
