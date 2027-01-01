# prox

Media and HLS streaming proxy built with TypeScript and [Hono](https://hono.dev), deployable to both Cloudflare Workers and Fastly Compute from a single codebase.

## Features

- HLS playlist proxying with automatic URI rewriting (segments, keys, maps, variants) routed back through the proxy
- Media file proxy with content-type validation and Range/seek support; responses stream without a size cap
- CORS enabled for browser-based playback
- Authenticated general-purpose HTTPS egress (`POST /fetch`) for server-to-server callers
- Dual-platform: shared app with per-platform entrypoints (`src/index.cloudflare.ts`, `src/index.fastly.ts`)

## Endpoints

### `GET /hls?url=<encoded-url>`

Fetches an HLS playlist, rewrites every URI it contains so playback continues through the proxy, and propagates the original query string (e.g. auth tokens) to upstream segment URLs. Non-playlist responses (`.ts` segments, binary) are streamed through unchanged. Playlists larger than 10 MB are passed through without rewriting.

### `GET /media?url=<encoded-url>`

Proxies a single media file. Only `http`/`https` targets whose response has a known media content type (video, audio, image) are served; anything else is rejected with `415`. Responses stream without a size cap, so multi-GB files and Range seeks both work. A valid upstream `Content-Disposition: attachment` (for example from a presigned S3 download URL) is forwarded with a sanitized filename so downloads keep their name; otherwise the response is `inline` for playback.

### `POST /fetch` (authenticated egress)

General-purpose server-to-server egress to any public HTTPS target — no host allowlist. It always fails closed: the caller must send a shared secret in a header, either `X-Signing-Secret` matching the worker's `SIGNING_SECRET` (the same value the signing client already holds) or `X-API-Key` matching `API_KEY`. A `?key=` query parameter is never accepted, and when neither secret is configured every `/fetch` request is `401`, so this can never become an open proxy. It is not CORS-enabled and must never be called from a browser.

Request (`Content-Type: application/json`):

```json
{
  "url": "https://api.example.com/path?query=1",
  "method": "GET",
  "headers": { "Cookie": "session=...", "User-Agent": "..." },
  "body": "optional text body (or \"bodyBase64\": \"...\" for binary)",
  "redirect": "manual",
  "timeoutMs": 20000
}
```

- `url` (required): `https` only, no embedded credentials; loopback/private/link-local/reserved IP literals, `localhost`, `*.local`, `*.internal` and single-label hostnames are rejected with `400`.
- `method`: `GET` (default), `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` or `OPTIONS`. `GET`/`HEAD` cannot carry a body.
- `headers`: string or string-array values, forwarded as-is except hop-by-hop headers, `Host`, `cf-*`/`proxy-*`, client-IP headers, and the proxy's own `X-API-Key`/`X-Signing-Secret` (dropped, never leaked upstream).
- `body` / `bodyBase64`: mutually exclusive, 10 MiB maximum.
- `redirect`: `manual` (default — 3xx is returned to the caller, including its `Set-Cookie`), `follow`, or `error`.
- `timeoutMs`: 1000–30000, default 20000.

Response: HTTP `200` with a JSON envelope whenever the upstream fetch completed, whatever the upstream status; proxy-side failures use `400`/`401`/`413`/`429`/`502`/`504` with `{ "error": "..." }`.

```json
{
  "status": 200,
  "statusText": "OK",
  "url": "https://api.example.com/path?query=1",
  "headers": { "content-type": "application/json" },
  "setCookie": ["session=...; Path=/; HttpOnly"],
  "contentType": "application/json",
  "body": "{\"ok\":true}",
  "bodyEncoding": "text"
}
```

`headers` uses lowercased names and excludes `set-cookie` (returned separately as the multi-value `setCookie` array), `content-length` and `content-encoding`. Textual bodies (JSON included) are returned as `bodyEncoding: "text"`; anything else is `"base64"`. Response bodies over 10 MiB are rejected with `413`.

## Known build-time advisories

`pnpm audit` reports `node-tar` advisories from `@fastly/js-compute`'s toolchain dependency. These are accepted: `tar` runs only during local builds to extract Fastly's published toolchain archives over HTTPS, and no patched version (`>=8.0.0`) is compatible with the current toolchain.

## Authentication

Two optional secrets, both Cloudflare-only (the Fastly Compute runtime does not provide environment variables, so authentication only applies on Cloudflare unless the value is provided by the platform integration). When neither is set, authentication is disabled for `/media` and `/hls` — but `POST /fetch` still fails closed with `401` (see its endpoint section).

### Signed URLs (recommended)

Set `SIGNING_SECRET` to require short-lived signed URLs on `/media` and `/hls`. The signing client (mavesx, via its `PROXY_SIGNING_SECRET` env with the same value) appends `exp` (unix seconds) and `sig` to every browser-bound proxy URL:

```
/media?url=<encoded-url>&exp=<unix-seconds>&sig=<signature>
```

`sig` is base64url-without-padding HMAC-SHA256 over the canonical string `v1\n<type>\n<exp>\n<targetUrl>`, where `type` is `media` or `hls` matching the endpoint and `targetUrl` is the exact string carried by the `url` parameter. The proxy verifies the signature timing-safely and rejects expired signatures and expiries more than 24 hours in the future with `401`.

For HLS, the proxy signs every rewritten playlist URI (variants, segments, keys, maps) itself with the same secret and the incoming `exp`, so playback continues without any static key in the browser. The `exp`/`sig`/`key` parameters are never propagated to the upstream.

A static API key in a browser-visible URL is not a secret — anyone who sees the network request can reuse it for any target until it is rotated — which is why signed URLs scoped to one target and expiry are the browser-facing mechanism.

### API key

When only `API_KEY` is set, every request must include the key via the `X-API-Key` header or the `key` query parameter; otherwise the proxy responds with `401`. For HLS playback the proxy appends a query-supplied key to every rewritten URI in the playlist.

Once `SIGNING_SECRET` is set, the API key is accepted **only** via the `X-API-Key` header, for server-to-server calls; a correct `key` query parameter is rejected. Header-authenticated playlist requests still get signed rewritten URIs, so a browser can fetch the segments. Rotate any API key that was ever exposed in browser URLs, or remove it entirely if no server-to-server caller needs it.

### Cloudflare Workers

```bash
wrangler secret put SIGNING_SECRET   # production
wrangler secret put API_KEY          # optional, server-to-server only
```

For local development, create a `.dev.vars` file (gitignored):

```
SIGNING_SECRET=dev-signing-secret
API_KEY=dev-secret
```

### Safe rollout order

1. Set `PROXY_SIGNING_SECRET` (same value as the future `SIGNING_SECRET`) on the signing client and deploy it first — it starts emitting `exp`/`sig` URLs, which an older proxy simply ignores.
2. Then set `SIGNING_SECRET` on the worker and deploy prox. From that moment unsigned requests and `?key=` are rejected, with no 401 window for the already-deployed client.
3. Rotate or remove the old `API_KEY` if it was ever sent in browser URLs.

## Security notes

- Only `http` and `https` target URLs are accepted; other schemes are rejected with `400`.
- `/hls` sanitizes upstream content types: unknown types are served as `application/octet-stream` with `X-Content-Type-Options: nosniff`, so upstream HTML can never execute on the proxy domain.
- Query strings from the playlist URL (e.g. auth tokens) are only propagated to rewritten URIs on the same origin; they are never sent to third-party hosts referenced by the playlist.
- Rate limiting (Cloudflare only): authenticated `/media`, `/hls` and `/fetch` requests are capped per client IP (600/minute); `/media` and `/hls` are additionally capped per IP+target (180/minute, keyed on a hash of the target URL — `/fetch` targets live in the JSON body, so only the per-IP cap applies there) via Workers Rate Limiting bindings in `wrangler.toml`; exceeding either returns `429` with `Retry-After: 60`. Counters are per Cloudflare location and approximate. Without the bindings (Fastly, dev) or without a `cf-connecting-ip` header, limiting is skipped. This brakes replay/hotlinking of a leaked signed URL until it expires.
- The root path `/` returns `404`; only `/media`, `/hls` and `POST /fetch` are served.
- `/fetch` is authenticated egress, not an open proxy: header secret required, HTTPS-only, non-public IP literals and intranet hostnames rejected, redirects manual by default, 10 MiB body caps. Hostnames are not DNS-resolved before fetching; the Workers fetch platform is the boundary for names resolving to non-public addresses.
- Optional authentication: set `SIGNING_SECRET` for short-lived signed URLs (recommended) and/or `API_KEY` for server-to-server header auth (see above). A leaked signed URL only works for its one target until `exp`; a leaked static key in a browser URL works for any target until rotated.

## Tech stack

- [Hono](https://hono.dev) — fast web framework for edge runtimes
- TypeScript
- Cloudflare Workers + Wrangler
- Fastly Compute + `js-compute-runtime`
- Biome (via ultracite) — formatter and linter
- Vitest — unit tests

## Prerequisites

- Node.js >= 22
- pnpm
- Cloudflare account (for Workers deploy) and/or Fastly CLI (for Compute deploy)

## Installation

```bash
# Install dependencies
pnpm install
```

## Development

```bash
pnpm dev:cloudflare    # local dev server (Cloudflare)
pnpm typecheck         # tsc --noEmit
pnpm lint              # biome lint
pnpm format            # biome format --write .
pnpm test              # vitest run
```

## Deployment

### Cloudflare Workers

```bash
pnpm deploy:cloudflare   # wrangler deploy src/index.cloudflare.ts
```

Configuration lives in `wrangler.toml` (worker name `proxy`, compatibility date, smart placement, observability, and the `IP_RATE_LIMITER` / `TARGET_RATE_LIMITER` rate-limit bindings). No new bindings are needed for `/fetch`; it reuses the existing secrets — `SIGNING_SECRET` (required for signed URLs and accepted by `/fetch` via `X-Signing-Secret`) and optionally `API_KEY` (accepted by `/fetch` via `X-API-Key`) — set with `wrangler secret put <name>` as shown under Authentication. `/fetch` is effectively Cloudflare-only: Fastly provides no env secrets, so it always returns `401` there.

### Fastly Compute

```bash
pnpm deploy:fastly
```

Requires the Fastly CLI. The service ID is configured in `fastly.toml`; the CLI will prompt to create a service if it is empty.
