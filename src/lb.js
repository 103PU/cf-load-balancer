import {
  ALLOWED_HTTP_METHODS,
  applyDefaultCors,
  applySecurityHeaders,
  buildUpstreamHeaders,
  corsPreflight,
  isCorsPreflight,
  jsonResponse,
  resolveEdgeSecret,
  safeEqual
} from "./headers.js";

const UPSTREAM_PREFIX = "LB_UPSTREAM_";
const STATUS_PATH = "/__lb/status";
// Upstreams are replicas of the same app: 429/500 are app semantics (per-client
// limits, deterministic bugs), so only platform-level failures trigger failover.
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD"]);
const MAX_RETRY_AFTER_MS = 300_000;

const DEFAULTS = {
  timeoutMs: 10_000,
  cooldownMs: 30_000,
  maxAttempts: 3
};

class UpstreamTimeoutError extends Error {}

function readInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.min(Math.max(parsed, min), max);
}

function readFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

function parseWeights(raw) {
  const weights = new Map();

  for (const entry of String(raw ?? "").split(/[,;\s]+/)) {
    const [name, value] = entry.split("=");

    if (name && value !== undefined) {
      weights.set(name.trim().toUpperCase(), readInt(value, 1, 0, 1000));
    }
  }

  return weights;
}

function discover(env) {
  const weights = parseWeights(env.LB_UPSTREAM_WEIGHTS);
  const upstreams = [];

  for (const key of Object.keys(env).sort()) {
    const binding = env[key];

    if (key.startsWith(UPSTREAM_PREFIX) && typeof binding?.fetch === "function") {
      const name = key.slice(UPSTREAM_PREFIX.length);
      upstreams.push({ name, binding, weight: weights.get(name.toUpperCase()) ?? 1 });
    }
  }

  return {
    upstreams,
    config: {
      timeoutMs: readInt(env.LB_TIMEOUT_MS, DEFAULTS.timeoutMs, 1, 600_000),
      cooldownMs: readInt(env.LB_CIRCUIT_COOLDOWN_MS, DEFAULTS.cooldownMs, 0, 3_600_000),
      maxAttempts: readInt(env.LB_MAX_ATTEMPTS, DEFAULTS.maxAttempts, 1, 10),
      debug: readFlag(env.LB_DEBUG),
      requireAuth: readFlag(env.LB_REQUIRE_AUTH),
      secret: env.PROXY_SECRET_KEY || ""
    }
  };
}

export function parseRetryAfter(value, nowMs) {
  if (!value) {
    return 0;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(seconds * 1000, 0), MAX_RETRY_AFTER_MS);
  }

  const date = Date.parse(value);

  return Number.isNaN(date) ? 0 : Math.min(Math.max(date - nowMs, 0), MAX_RETRY_AFTER_MS);
}

export function createBalancer({ now = Date.now } = {}) {
  const currentWeights = new Map();
  const openUntil = new Map();

  return {
    now,

    // Smooth weighted round-robin (nginx) over healthy upstreams, then the rest of
    // the healthy ones as failover, then open circuits soonest-to-recover first.
    order(upstreams) {
      const t = now();
      const healthy = [];
      const open = [];

      for (const upstream of upstreams) {
        if (upstream.weight <= 0) {
          continue;
        }

        if ((openUntil.get(upstream.name) ?? 0) > t) {
          open.push(upstream);
        } else {
          healthy.push(upstream);
        }
      }

      open.sort((a, b) => openUntil.get(a.name) - openUntil.get(b.name));

      if (healthy.length === 0) {
        return open;
      }

      let total = 0;
      let bestIndex = 0;
      let bestWeight = -Infinity;

      for (let i = 0; i < healthy.length; i += 1) {
        const { name, weight } = healthy[i];
        const current = (currentWeights.get(name) ?? 0) + weight;
        currentWeights.set(name, current);
        total += weight;

        if (current > bestWeight) {
          bestWeight = current;
          bestIndex = i;
        }
      }

      currentWeights.set(healthy[bestIndex].name, bestWeight - total);

      return [...healthy.slice(bestIndex), ...healthy.slice(0, bestIndex), ...open];
    },

    markFailure(name, cooldownMs, retryAfterMs = 0) {
      const t = now();
      const wasOpen = (openUntil.get(name) ?? 0) > t;
      openUntil.set(name, t + Math.max(cooldownMs, retryAfterMs));
      return !wasOpen;
    },

    markSuccess(name) {
      openUntil.delete(name);
    },

    snapshot(upstreams) {
      const t = now();

      return upstreams.map(({ name, weight }) => {
        const remaining = Math.max((openUntil.get(name) ?? 0) - t, 0);
        return { name, weight, circuitOpen: remaining > 0, openForMs: remaining };
      });
    }
  };
}

let balancer = createBalancer();
let discoveryCache = new WeakMap();

export function resetLoadBalancerState(options) {
  balancer = createBalancer(options);
  discoveryCache = new WeakMap();
}

export function resolveLoadBalancer(env) {
  let resolved = discoveryCache.get(env);

  if (!resolved) {
    resolved = discover(env);
    discoveryCache.set(env, resolved);
  }

  return resolved;
}

function discard(response) {
  try {
    response.body?.cancel().catch(() => {});
  } catch {
    // Body already locked or consumed; nothing to release.
  }
}

async function callUpstream(binding, request, headers, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const pending = Promise.resolve().then(() =>
    binding.fetch(new Request(request, { headers, signal: controller.signal }))
  );
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new UpstreamTimeoutError("Upstream timed out"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([pending, timeout]);
  } catch (error) {
    if (error instanceof UpstreamTimeoutError) {
      pending.then(discard, () => {});
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function logEvent(event) {
  console.log(JSON.stringify({ source: "lb", ...event }));
}

function finalize(request, response, upstream, attempts, config, env) {
  if (response.status === 101 || response.webSocket) {
    return response;
  }

  if (isCorsPreflight(request) && !response.headers.has("access-control-allow-origin")) {
    discard(response);
    return corsPreflight(request, env);
  }

  const headers = new Headers(response.headers);
  applyDefaultCors(headers, request, env);
  applySecurityHeaders(headers);

  if (config.debug) {
    headers.set("X-LB-Upstream", upstream.name);
    headers.set("X-LB-Attempts", String(attempts));
  }

  const bodyless = response.status === 204 || response.status === 304;

  if (bodyless) {
    discard(response);
  }

  return new Response(bodyless ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export async function handleLoadBalancerRequest(request, { upstreams, config }, env = {}) {
  const method = request.method.toUpperCase();

  if (!ALLOWED_HTTP_METHODS.has(method)) {
    return jsonResponse({ error: "Method not allowed" }, 405, {}, request, env);
  }

  if (config.requireAuth) {
    if (isCorsPreflight(request)) {
      return corsPreflight(request, env);
    }

    if (!config.secret) {
      return jsonResponse({ error: "Server missing PROXY_SECRET_KEY" }, 500, {}, request, env);
    }

    if (!safeEqual(request.headers.get("x-lb-key") ?? "", config.secret)) {
      return jsonResponse({ error: "Unauthorized" }, 401, {}, request, env);
    }
  }

  if (config.debug && method === "GET" && new URL(request.url).pathname === STATUS_PATH) {
    return jsonResponse({ scope: "isolate", upstreams: balancer.snapshot(upstreams) }, 200, {}, request, env);
  }

  const candidates = balancer.order(upstreams);

  if (candidates.length === 0) {
    return jsonResponse({ error: "No upstream available" }, 503, {}, request, env);
  }

  const isWebSocket = (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  // Bodies are streams and cannot be replayed, so only idempotent requests fail over.
  const attempts =
    IDEMPOTENT_METHODS.has(method) && !isWebSocket
      ? Math.min(config.maxAttempts, candidates.length)
      : 1;
  const resolvedEdgeSecret = await resolveEdgeSecret(env);
  const headers = buildUpstreamHeaders(request, isWebSocket, env, resolvedEdgeSecret);
  let lastFailure = "error";

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const upstream = candidates[attempt - 1];
    let response;

    try {
      response = await callUpstream(upstream.binding, request, headers, config.timeoutMs);
    } catch (error) {
      lastFailure = error instanceof UpstreamTimeoutError ? "timeout" : "error";

      if (balancer.markFailure(upstream.name, config.cooldownMs)) {
        logEvent({ evt: "circuit_open", upstream: upstream.name, reason: lastFailure, attempt });
      }

      continue;
    }

    if (!RETRYABLE_STATUS.has(response.status)) {
      balancer.markSuccess(upstream.name);
      return finalize(request, response, upstream, attempt, config, env);
    }

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), balancer.now());

    if (balancer.markFailure(upstream.name, config.cooldownMs, retryAfterMs)) {
      logEvent({ evt: "circuit_open", upstream: upstream.name, status: response.status, attempt });
    }

    if (attempt === attempts) {
      return finalize(request, response, upstream, attempt, config, env);
    }

    discard(response);
  }

  return jsonResponse(
    { error: lastFailure === "timeout" ? "Upstream timed out" : "Upstream unavailable" },
    lastFailure === "timeout" ? 504 : 502,
    {},
    request,
    env
  );
}
