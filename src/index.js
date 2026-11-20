import {
  CORS_HEADERS,
  buildDirectProxyHeaders,
  corsPreflight,
  jsonResponse,
  safeEqual
} from "./headers.js";
import { handleLoadBalancerRequest, resolveLoadBalancer } from "./lb.js";

function resolveDirectTargetUrl(request, hasUpstreams) {
  const header = request.headers.get("X-Target-Url");

  if (header || hasUpstreams) {
    return header;
  }

  // With upstreams configured, ?url= belongs to the app behind the LB.
  return new URL(request.url).searchParams.get("url");
}

function parseTargetUrl(targetUrlStr) {
  try {
    const targetUrl = new URL(targetUrlStr);

    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      return { error: jsonResponse({ error: "Unsupported target URL protocol" }, 400) };
    }

    return { targetUrl };
  } catch {
    return { error: jsonResponse({ error: "Invalid target URL" }, 400) };
  }
}

function createDirectProxyInit(request) {
  const init = {
    method: request.method,
    headers: buildDirectProxyHeaders(request),
    redirect: "follow"
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }

  return init;
}

async function handleDirectProxyRequest(request, env, directTargetUrlStr) {
  if (request.method === "OPTIONS") {
    return corsPreflight();
  }

  if (!env.PROXY_SECRET_KEY) {
    return jsonResponse({ error: "Server missing PROXY_SECRET_KEY" }, 500);
  }

  if (!safeEqual(request.headers.get("Authorization") ?? "", `Bearer ${env.PROXY_SECRET_KEY}`)) {
    return jsonResponse({ error: "Unauthorized / Missing API Key" }, 401);
  }

  if (request.method === "CONNECT") {
    return jsonResponse(
      { error: "CONNECT tunnel proxy is not supported by this Worker. Use X-Target-Url or ?url=." },
      501
    );
  }

  if (!directTargetUrlStr) {
    return jsonResponse({ error: "Missing target URL" }, 400);
  }

  const { targetUrl, error } = parseTargetUrl(directTargetUrlStr);

  if (error) {
    return error;
  }

  try {
    const response = await fetch(new Request(targetUrl.toString(), createDirectProxyInit(request)));
    const responseHeaders = new Headers(response.headers);

    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      responseHeaders.set(name, value);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders
    });
  } catch {
    return jsonResponse({ error: "Proxy Execution Failed" }, 502);
  }
}

export default {
  async fetch(request, env = {}) {
    const loadBalancer = resolveLoadBalancer(env);
    const hasUpstreams = loadBalancer.upstreams.length > 0;
    const directTargetUrlStr = resolveDirectTargetUrl(request, hasUpstreams);

    if (hasUpstreams && !directTargetUrlStr) {
      return handleLoadBalancerRequest(request, loadBalancer);
    }

    return handleDirectProxyRequest(request, env, directTargetUrlStr);
  }
};
