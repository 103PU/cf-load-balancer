# Secure Proxy Worker

Cloudflare Worker proxy with 9Router relay compatibility, optional bearer auth for direct calls, and CORS for browser/direct calls.

## Setup

    rtk proxy powershell -NoProfile -Command "npm install"
    rtk proxy powershell -NoProfile -Command "npx wrangler login"
    rtk proxy powershell -NoProfile -Command "npx wrangler deploy"
    rtk proxy powershell -NoProfile -Command "npx wrangler secret put PROXY_SECRET_KEY"

Alternative first deploy with a local ignored secret file:

    rtk proxy powershell -NoProfile -Command "Copy-Item .env.example .env.production"
    # Edit .env.production and set PROXY_SECRET_KEY.
    rtk proxy powershell -NoProfile -Command "npx wrangler deploy --secrets-file .env.production"

## Test

9Router relay mode, no proxy bearer required:

    curl -X GET "https://secure-proxy.<account>.workers.dev" ^
      -H "x-relay-target: https://api.myip.com" ^
      -H "x-relay-path: /" ^
      -H "Accept: application/json"

Relay mode preserves upstream Authorization for provider calls:

    curl -X GET "https://secure-proxy.<account>.workers.dev" ^
      -H "x-relay-target: https://api.example.com" ^
      -H "x-relay-path: /v1/models" ^
      -H "Authorization: Bearer <provider-key>"

Header mode:

    curl -X GET "https://secure-proxy.<account>.workers.dev" ^
      -H "Authorization: Bearer <secret>" ^
      -H "X-Target-Url: https://api.myip.com" ^
      -H "Accept: application/json"

Query fallback mode:

    curl -X GET "https://secure-proxy.<account>.workers.dev/?url=https%3A%2F%2Fapi.myip.com" ^
      -H "Authorization: Bearer <secret>" ^
      -H "Accept: application/json"

    curl -X GET "https://secure-proxy.<account>.workers.dev" ^
      -H "Authorization: Bearer wrong-key" ^
      -H "X-Target-Url: https://api.myip.com"

    curl -X GET "https://secure-proxy.<account>.workers.dev" ^
      -H "Authorization: Bearer <secret>"

Expected: relay mode returns target data without proxy bearer auth; direct mode with valid proxy key returns target data; wrong direct key returns 401; missing target URL returns 400.

Relay mode follows 9Router's deployed Worker shape: it reads x-relay-target and x-relay-path, keeps provider Authorization intact, returns upstream headers as-is, and uses duplex: half for request bodies. It also strips Cloudflare and forwarded client identity headers before forwarding to reduce IP/header leakage.

Direct/browser mode supports X-Target-Url or ?url= and still requires PROXY_SECRET_KEY bearer auth. It does not implement raw CONNECT tunneling.

Security note: relay mode is intentionally unauthenticated so 9Router pools that cannot send proxy bearer auth can use it. Treat the workers.dev URL as sensitive, avoid logging request bodies or provider keys, and add Cloudflare-side IP/rate controls if this must not be public.

Do not commit real secrets. .env.production is ignored.

## Load balancer mode

Set `LOAD_BALANCER_TARGETS` to a comma, semicolon, or newline separated list of origin URLs:

```jsonc
{
  "vars": {
    "LOAD_BALANCER_TARGETS": "https://origin-a.example,https://origin-b.example"
  }
}
```

When a request does not include `x-relay-target`, `X-Target-Url`, or `?url=`, the Worker becomes a public reverse-proxy load balancer:

- Preserves the incoming path and query string.
- Uses in-isolate round-robin selection with no KV/Durable Object latency.
- Retries `GET` and `HEAD` on `429`, `500`, `502`, `503`, and `504` against the next origin.
- Does not retry body methods, so `POST`/`PUT` requests are not duplicated.
- Strips hop-by-hop, Cloudflare client-IP, and forwarded identity headers before upstream fetches.
# cf-load-balancer
