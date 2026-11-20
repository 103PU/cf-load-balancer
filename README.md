# cf-load-balancer (Secure Proxy Worker)

Cloudflare Worker that load-balances traffic across several deployments of the same Worker (blue/green, prod/backup, ...) over **service bindings**, at zero cost on Workers Free. It also keeps an authenticated direct-proxy mode with CORS.

## Modes

Routing order for every request:

1. `X-Target-Url` header → **direct proxy** (bearer auth, fetches the public Internet).
2. At least one `LB_UPSTREAM_*` service binding → **load balancer**.
3. Nothing configured → direct proxy, where `?url=` is also accepted.

`?url=` only selects the direct proxy when no upstream is bound, so app URLs such as `/login?url=/dashboard` reach your app through the LB.

## Load balancer mode

### Why it costs nothing

- Calls through a service binding are not billed as extra requests: one client request = one billed request, however many upstreams are tried.
- Traffic between the LB and upstreams never leaves Cloudflare.
- No KV, Durable Objects, Cache API or Workers Caching: health and round-robin state live in isolate memory. (Enabling Workers Caching would make binding calls billable, so the LB deliberately does not cache.)

### Configure upstreams

Deploy the upstream Workers first (same account), then bind them in `wrangler.jsonc`. Every binding whose name starts with `LB_UPSTREAM_` is an upstream:

```jsonc
"services": [
  { "binding": "LB_UPSTREAM_BLUE", "service": "my-app" },
  { "binding": "LB_UPSTREAM_GREEN", "service": "my-app-green" }
]
```

A wrong `service` name makes `wrangler deploy` fail.

| Var | Default | Meaning |
|-----|---------|---------|
| `LB_UPSTREAM_WEIGHTS` | empty (all 1) | `BLUE=3,GREEN=1`. `0` drains an upstream (no new traffic). |
| `LB_TIMEOUT_MS` | `20000` *(default `10000`)* | Per-attempt timeout until response headers arrive (`20000` in prod `wrangler.jsonc` for Workers AI `/api/support/chat` headroom); bodies stream freely. |
| `LB_CIRCUIT_COOLDOWN_MS` | `30000` | How long a failing upstream is skipped. |
| `LB_MAX_ATTEMPTS` | `3` | Max upstreams tried for one GET/HEAD request. |
| `LB_DEBUG` | `0` | Adds `X-LB-Upstream`/`X-LB-Attempts` and enables `GET /__lb/status`. |
| `LB_REQUIRE_AUTH` | `0` | Requires `X-LB-Key: <PROXY_SECRET_KEY>`; the header is stripped before forwarding. |

### Behaviour

- **Smooth weighted round-robin**: traffic is spread by weight without bursts (`3:1` → `B B G B`).
- **Failover**: GET/HEAD move to the next upstream on a thrown error, a timeout, or `502/503/504`. Each upstream is tried at most once per request, so there is no sleep/backoff.
- **No retry for body methods**: POST/PUT/PATCH/DELETE and WebSocket upgrades are sent exactly once.
- **Circuit breaker**: a failed upstream is skipped for the cooldown, or longer if it returns `Retry-After` (capped at 5 minutes). A success closes it. If every circuit is open the LB still tries them, oldest first.
- `429` and `500` are application answers and are passed through unchanged.
- All upstreams failed → `502 {"error":"Upstream unavailable"}` (`504` if the last attempt timed out). Error details are never exposed.
- **Headers**: the upstream sees the public URL and host of the LB. Hop-by-hop headers and client-spoofable `X-Forwarded-For`/`X-Real-IP`/`True-Client-IP` are removed. `CF-Connecting-IP` is kept because Cloudflare's edge sets it. `X-Forwarded-For/Host/Proto` are rebuilt from trusted values. The app's own `Authorization` header and cookies pass through.
- **CORS**: OPTIONS is forwarded to the upstream. Default `Access-Control-*` headers are only added when the upstream sets no `Access-Control-Allow-Origin`, so the app's own CORS policy (with credentials, for example) wins.

### Blue/green cutover

1. Deploy the new version to the idle Worker (e.g. `my-app-green`).
2. Set `LB_UPSTREAM_WEIGHTS="BLUE=1,GREEN=1"` (canary), then `BLUE=0,GREEN=1` (cutover). This can be changed in the dashboard without redeploying code.
3. Roll back by swapping the weights.

### Debug

With `LB_DEBUG=1`:

    curl -i https://secure-proxy.<account>.workers.dev/any/path
    # X-LB-Upstream: GREEN
    # X-LB-Attempts: 1

    curl https://secure-proxy.<account>.workers.dev/__lb/status
    # {"scope":"isolate","upstreams":[{"name":"BLUE","weight":1,"circuitOpen":false,"openForMs":0}, ...]}

Failover events are logged as one JSON line, e.g. `{"source":"lb","evt":"circuit_open","upstream":"BLUE","status":503,"attempt":1}`. Headers, bodies and secrets are never logged. Without `LB_DEBUG`, `/__lb/status` is forwarded to your app like any other path.

### Limits

- **CPU**: on Workers Free the 10 ms CPU budget is shared by the LB and the upstream. The LB itself uses well under 1 ms, but a CPU-heavy upstream can still hit error 1102.
- **Per-isolate state**: round-robin position and circuit state are kept per isolate. Distribution is even statistically, not exactly across the globe.
- At most 32 Worker invocations and 50 subrequests per request. Keep `LB_MAX_ATTEMPTS` small.
- WebSocket upgrades are passed through as-is (101), but behaviour over service bindings should be tested in your deployment.
- Upstreams must be in the same account and deployed before the LB.

### Try it locally (free)

    npm run dev:lb

This starts the LB with two echo upstreams (`examples/echo-upstream`, BLUE and GREEN) and `LB_DEBUG=1`:

    curl -i http://127.0.0.1:8787/x              # alternates BLUE / GREEN
    curl -i "http://127.0.0.1:8787/x?fail=blue"  # BLUE returns 503 -> failover to GREEN, circuit opens
    curl http://127.0.0.1:8787/__lb/status

`wrangler.lb-local.jsonc` is for local development only. Do not deploy it.

## Direct proxy mode

Requires `Authorization: Bearer <PROXY_SECRET_KEY>`. The header is stripped before forwarding, together with Cloudflare and forwarded client identity headers.

    curl "https://secure-proxy.<account>.workers.dev" ^
      -H "Authorization: Bearer <secret>" ^
      -H "X-Target-Url: https://api.myip.com"

Without upstreams, `?url=` works as well:

    curl "https://secure-proxy.<account>.workers.dev/?url=https%3A%2F%2Fapi.myip.com" ^
      -H "Authorization: Bearer <secret>"

A wrong key returns 401 and a missing target returns 400. Upstream failures return a generic 502. Raw CONNECT tunnelling is not supported. CORS preflight is answered by the Worker.

## Zero-Quota Workers Static Assets (`103pu.top` Production Mode)

In production (`wrangler.jsonc`), `secure-proxy` fronts `https://103pu.top` with Cloudflare Workers Static Assets (`assets.directory = "./dist"`, `not_found_handling = "single-page-application"`):

- **Zero Worker Invocations for SPA & Static Files**: HTML routes and `/assets/*` are served directly from Cloudflare Edge CDN (`dist/` is git-ignored and synced from `Keylicensedashboard`'s clean build).
- **`run_worker_first` (`34` explicit patterns)**: Routes `/api/*`, `/auth/*`, `/oauth/callback*`, `/health`, `/__lb/status`, `/admin/*` API aliases (with negative guard `!/admin/apps/*/settings/*` so SPA settings views stay on Edge CDN) to the Worker, which forwards over Service Binding `LB_UPSTREAM_BLUE` → `keylicensedashboard`.
- **Mandatory `--keep-vars` Deploy Rule**: Remote dashboard secrets (`PROXY_SECRET_KEY`, `GITHUB_TOKEN`) live on Cloudflare and are NOT committed to `wrangler.jsonc`. **Always** deploy with `--keep-vars`:

```powershell
# 1. Sync clean dist/ from Keylicensedashboard release build into ./dist
# 2. Verify unit tests & syntax before deploying:
rtk proxy npm run check
# 3. Deploy while preserving remote secrets/vars:
rtk proxy npm exec -- wrangler deploy --keep-vars
```

## Setup

```powershell
rtk proxy npm install
rtk proxy npx wrangler login
rtk proxy npm exec -- wrangler deploy --keep-vars
rtk proxy npx wrangler secret put PROXY_SECRET_KEY
```

## Test

    npm test          # node --test, no network
    npm run check     # tests + syntax check + wrangler deploy --dry-run

## Security

- Load secrets only with `wrangler secret put`. Never commit them. `.env.production` is git-ignored.
- If `PROXY_SECRET_KEY` has ever been stored in plaintext or shared, rotate it: generate a new value, run `npx wrangler secret put PROXY_SECRET_KEY`, then delete the old local copy.
- Keys are compared in constant time.
- The LB is public by default (it fronts a public app). Set `LB_REQUIRE_AUTH=1` for private and server-to-server deployments.
