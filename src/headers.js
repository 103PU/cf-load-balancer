export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, X-Target-Url, X-LB-Key, Content-Type, Accept",
  "Access-Control-Max-Age": "86400"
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
  "x-lb-key",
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
  "true-client-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip"
];

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const encoder = new TextEncoder();

export function jsonResponse(payload, status, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

export function corsPreflight() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS
  });
}

export function isCorsPreflight(request) {
  return request.method === "OPTIONS" && request.headers.has("access-control-request-method");
}

export function applyDefaultCors(headers) {
  if (headers.has("access-control-allow-origin")) {
    return;
  }

  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }
}

export function safeEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }

  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  let diff = a.length ^ b.length;

  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ (b.length > 0 ? b[i % b.length] : 0);
  }

  return diff === 0;
}

export function buildDirectProxyHeaders(request) {
  const headers = new Headers(request.headers);

  for (const name of DIRECT_PROXY_HEADERS_TO_DROP) {
    headers.delete(name);
  }

  headers.delete("authorization");

  if (!headers.has("user-agent")) {
    headers.set("User-Agent", USER_AGENT);
  }

  return headers;
}

export function buildUpstreamHeaders(request, keepUpgrade) {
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

  return headers;
}
