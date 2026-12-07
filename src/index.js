import {
  ALLOWED_HTTP_METHODS,
  applySecurityHeaders,
  buildDirectProxyHeaders,
  corsPreflight,
  getCorsHeaders,
  jsonResponse,
  safeEqual
} from "./headers.js";
import { handleLoadBalancerRequest, resolveLoadBalancer } from "./lb.js";

export const DEFAULT_PROXY_ALLOWED_HOSTS = [
  "api.henrikdev.xyz",
  "valorant-api.com",
  "media.valorant-api.com",
  "auth.riotgames.com",
  "entitlements.auth.riotgames.com",
  "riot-geo.pas.si.riotgames.com",
  "playerpreferences.riotgames.com",
  "*.a.pvp.net"
].join(",");

const DIRECT_PROXY_DEFAULT_TIMEOUT_MS = 15_000;

function resolveDirectTargetUrl(request, hasUpstreams) {
  const header = request.headers.get("X-Target-Url");

  if (header || hasUpstreams) {
    return header;
  }

  // With upstreams configured, ?url= belongs to the app behind the LB.
  return new URL(request.url).searchParams.get("url");
}

export function parseAllowedProxyHosts(env) {
  const raw =
    env?.PROXY_ALLOWED_HOSTS === undefined || env?.PROXY_ALLOWED_HOSTS === null
      ? DEFAULT_PROXY_ALLOWED_HOSTS
      : String(env.PROXY_ALLOWED_HOSTS);

  return raw
    .split(/[,;\s]+/)
    .map((pattern) => pattern.trim().toLowerCase())
    .filter(Boolean);
}

function isDisallowedLiteralOrInternalHost(hostname) {
  if (!hostname || hostname.endsWith(".") || hostname.includes("..")) {
    return true;
  }

  // IPv6 literal ([::1]) or raw IPv4 literal (WHATWG URL normalizes hex/octal/decimal IPv4 to dotted quad)
  if (hostname.startsWith("[") || hostname.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    return true;
  }

  if (!/^[a-z0-9.-]+$/.test(hostname)) {
    return true;
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".workers.dev") ||
    hostname === "103pu.top" ||
    hostname.endsWith(".103pu.top")
  ) {
    return true;
  }

  return false;
}

export function isTargetHostAllowed(hostname, allowedPatterns) {
  const normalized = String(hostname ?? "").trim().toLowerCase();
  if (isDisallowedLiteralOrInternalHost(normalized)) {
    return false;
  }

  for (const pattern of allowedPatterns) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".a.pvp.net"
      if (suffix.length > 1 && normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === pattern) {
      return true;
    }
  }

  return false;
}

function parseTargetUrl(targetUrlStr, request, env) {
  let targetUrl;
  try {
    targetUrl = new URL(targetUrlStr);
  } catch {
    return { error: jsonResponse({ error: "Invalid target URL" }, 400, {}, request, env) };
  }

  if (targetUrl.protocol !== "https:") {
    return {
      error: jsonResponse(
        { error: "Unsupported target URL protocol: HTTPS required" },
        400,
        {},
        request,
        env
      )
    };
  }

  if (targetUrl.username || targetUrl.password) {
    return {
      error: jsonResponse(
        { error: "Target URL must not include credentials" },
        400,
        {},
        request,
        env
      )
    };
  }

  if (targetUrl.port !== "" && targetUrl.port !== "443") {
    return {
      error: jsonResponse(
        { error: "Non-standard target port is forbidden" },
        403,
        {},
        request,
        env
      )
    };
  }

  const allowedPatterns = parseAllowedProxyHosts(env);
  if (!isTargetHostAllowed(targetUrl.hostname, allowedPatterns)) {
    return {
      error: jsonResponse(
        { error: "Target host is not in allowlist" },
        403,
        {},
        request,
        env
      )
    };
  }

  return { targetUrl };
}

function createDirectProxyInit(request, signal) {
  const init = {
    method: request.method,
    headers: buildDirectProxyHeaders(request),
    // Never auto-follow 3xx redirects to prevent Open-Redirect SSRF to internal/unallowed hosts.
    redirect: "manual",
    signal
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }

  return init;
}

async function handleDirectProxyRequest(request, env, directTargetUrlStr) {
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return corsPreflight(request, env);
  }

  if (!env.PROXY_SECRET_KEY) {
    return jsonResponse({ error: "Server missing PROXY_SECRET_KEY" }, 500, {}, request, env);
  }

  if (!safeEqual(request.headers.get("Authorization") ?? "", `Bearer ${env.PROXY_SECRET_KEY}`)) {
    return jsonResponse({ error: "Unauthorized / Missing API Key" }, 401, {}, request, env);
  }

  if (method === "CONNECT") {
    return jsonResponse(
      { error: "CONNECT tunnel proxy is not supported by this Worker. Use X-Target-Url or ?url=." },
      501,
      {},
      request,
      env
    );
  }

  if (!ALLOWED_HTTP_METHODS.has(method)) {
    return jsonResponse({ error: "Method not allowed" }, 405, {}, request, env);
  }

  if (!directTargetUrlStr) {
    return jsonResponse({ error: "Missing target URL" }, 400, {}, request, env);
  }

  const { targetUrl, error } = parseTargetUrl(directTargetUrlStr, request, env);

  if (error) {
    return error;
  }

  const timeoutMs = Math.min(
    Math.max(Number.parseInt(env.PROXY_TIMEOUT_MS, 10) || DIRECT_PROXY_DEFAULT_TIMEOUT_MS, 100),
    60_000
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      new Request(targetUrl.toString(), createDirectProxyInit(request, controller.signal))
    );
    const responseHeaders = new Headers(response.headers);

    for (const [name, value] of Object.entries(getCorsHeaders(request, env))) {
      responseHeaders.set(name, value);
    }
    applySecurityHeaders(responseHeaders, { includeCsp: false });

    const bodyless =
      response.status === 204 ||
      response.status === 304 ||
      (response.status >= 300 && response.status < 400);

    if (response.status >= 300 && response.status < 400) {
      response.body?.cancel().catch(() => {});
    }

    return new Response(bodyless ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders
    });
  } catch {
    return jsonResponse({ error: "Proxy Execution Failed" }, 502, {}, request, env);
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env = {}) {
    const loadBalancer = resolveLoadBalancer(env);
    const hasUpstreams = loadBalancer.upstreams.length > 0;
    const directTargetUrlStr = resolveDirectTargetUrl(request, hasUpstreams);

    if (hasUpstreams && !directTargetUrlStr) {
      return handleLoadBalancerRequest(request, loadBalancer, env);
    }

    return handleDirectProxyRequest(request, env, directTargetUrlStr);
  }
};
