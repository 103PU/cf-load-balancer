export const DEFAULT_ALLOWED_ORIGINS = [
  "https://103pu.top",
  "https://www.103pu.top",
  "https://api-backup.103pu.top",
  "https://proxy.103pu.top"
];

export const ALLOWED_HTTP_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS"
]);

export const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://accounts.google.com https://apis.google.com https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com https://accounts.google.com",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' data: blob: https://103pu.top https://www.103pu.top https://api-backup.103pu.top https://proxy.103pu.top wss://103pu.top wss://www.103pu.top wss://api-backup.103pu.top https://accounts.google.com https://oauth2.googleapis.com https://www.googleapis.com https://challenges.cloudflare.com https://cloudflareinsights.com",
  "frame-src 'self' https://accounts.google.com https://challenges.cloudflare.com https://pay.payos.vn",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self' https://accounts.google.com"
].join("; ");

export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=(), payment=()"
};

const HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
];

const DIRECT_PROXY_HEADERS_TO_DROP = [
  ...HOP_HEADERS,
  "host",
  "content-length",
  "x-target-url",
  "x-target-authorization",
  "x-lb-key",
  "x-kld-edge-secret",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cdn-loop",
  "true-client-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip"
];

// Cloudflare overwrites cf-connecting-ip at the edge, so it stays trustworthy for
// same-account upstreams; these are the client-spoofable equivalents.
const UPSTREAM_HEADERS_TO_DROP = [
  "x-lb-key",
  "x-kld-edge-secret",
  "true-client-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip"
];

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const encoder = new TextEncoder();
const EDGE_SECRET_CACHE_TTL_MS = 60_000;
const edgeSecretBindingCache = new WeakMap();

export async function resolveEdgeSecret(env) {
  const storeBinding =
    typeof env?.KLD_EDGE_SECRET_STORE?.get === "function"
      ? env.KLD_EDGE_SECRET_STORE
      : typeof env?.KLD_EDGE_SECRET?.get === "function"
        ? env.KLD_EDGE_SECRET
        : null;

  if (storeBinding) {
    const now = Date.now();
    const cached = edgeSecretBindingCache.get(storeBinding);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    try {
      const fetched = await storeBinding.get();
      const normalized = typeof fetched === "string" ? fetched.trim() : "";
      if (normalized) {
        edgeSecretBindingCache.set(storeBinding, {
          value: normalized,
          expiresAt: now + EDGE_SECRET_CACHE_TTL_MS
        });
        return normalized;
      }
    } catch {
      // Fall through to legacy string binding if Secrets Store secret is not yet populated
    }
  }

  return typeof env?.KLD_EDGE_SECRET === "string" ? env.KLD_EDGE_SECRET.trim() : "";
}

function isTruthyFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

export function parseAllowedOrigins(env) {
  const raw = env?.CORS_ALLOWED_ORIGINS;
  if (raw === undefined || raw === null) {
    return DEFAULT_ALLOWED_ORIGINS;
  }

  const parsed = String(raw)
    .split(/[,;\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}

export function resolveAllowedOrigin(request, env) {
  const allowedOrigins = parseAllowedOrigins(env);
  const origin = request?.headers?.get("Origin")?.trim() ?? "";

  if (origin && allowedOrigins.includes(origin)) {
    return origin;
  }

  if (
    origin &&
    isTruthyFlag(env?.LB_DEBUG) &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  ) {
    return origin;
  }

  return allowedOrigins[0] ?? DEFAULT_ALLOWED_ORIGINS[0];
}

export function getCorsHeaders(request, env) {
  return {
    "Access-Control-Allow-Origin": resolveAllowedOrigin(request, env),
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, X-Target-Url, X-Target-Authorization, X-LB-Key, X-Rental-Session-Token, X-Admin-Token, Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

export const CORS_HEADERS = getCorsHeaders();

export function applySecurityHeaders(headers, { includeCsp = true } = {}) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }

  if (includeCsp && !headers.has("content-security-policy")) {
    headers.set("Content-Security-Policy", DEFAULT_CSP);
  }
}

export function jsonResponse(payload, status, extraHeaders = {}, request = undefined, env = undefined) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...getCorsHeaders(request, env),
    ...extraHeaders
  });
  applySecurityHeaders(headers, { includeCsp: false });

  return new Response(JSON.stringify(payload), {
    status,
    headers
  });
}

export function corsPreflight(request, env) {
  const headers = new Headers(getCorsHeaders(request, env));
  applySecurityHeaders(headers, { includeCsp: false });

  return new Response(null, {
    status: 204,
    headers
  });
}

export function isCorsPreflight(request) {
  return request.method === "OPTIONS" && request.headers.has("access-control-request-method");
}

export function applyDefaultCors(headers, request, env) {
  if (headers.has("access-control-allow-origin")) {
    return;
  }

  for (const [name, value] of Object.entries(getCorsHeaders(request, env))) {
    headers.set(name, value);
  }
}

export function safeEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }

  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;

  for (let i = 0; i < maxLen; i += 1) {
    const byteA = i < a.length ? a[i] : 0;
    const byteB = i < b.length ? b[i] : 0;
    diff |= byteA ^ byteB;
  }

  return diff === 0;
}

export function buildDirectProxyHeaders(request) {
  const upstreamAuth = request.headers.get("x-target-authorization");
  const headers = new Headers(request.headers);

  for (const name of DIRECT_PROXY_HEADERS_TO_DROP) {
    headers.delete(name);
  }

  headers.delete("authorization");
  if (upstreamAuth) {
    headers.set("Authorization", upstreamAuth);
  }

  if (!headers.has("user-agent")) {
    headers.set("User-Agent", USER_AGENT);
  }

  return headers;
}

export function buildUpstreamHeaders(request, keepUpgrade, env = undefined, resolvedEdgeSecret = undefined) {
  const headers = new Headers(request.headers);
  const url = new URL(request.url);

  for (const name of HOP_HEADERS) {
    if (keepUpgrade && (name === "connection" || name === "upgrade")) {
      continue;
    }

    headers.delete(name);
  }

  for (const name of UPSTREAM_HEADERS_TO_DROP) {
    headers.delete(name);
  }

  const clientIp = headers.get("cf-connecting-ip");

  if (clientIp) {
    headers.set("X-Forwarded-For", clientIp);
  }

  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));

  const edgeSecret =
    typeof resolvedEdgeSecret === "string"
      ? resolvedEdgeSecret.trim()
      : typeof env?.KLD_EDGE_SECRET === "string"
        ? env.KLD_EDGE_SECRET.trim()
        : "";
  if (edgeSecret) {
    headers.set("X-KLD-Edge-Secret", edgeSecret);
  }

  return headers;
}
