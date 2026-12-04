# prox

Media and HLS streaming proxy built with TypeScript and [Hono](https://hono.dev), deployable to both Cloudflare Workers and Fastly Compute from a single codebase.

## Features

- HLS playlist proxying with automatic URI rewriting (segments, keys, maps, variants) routed back through the proxy
- Media file proxy with content-type validation, Range/seek support, and a 1 GB size limit
- CORS enabled for browser-based playback
- Dual-platform: shared app with per-platform entrypoints (`src/index.cloudflare.ts`, `src/index.fastly.ts`)

## Endpoints

### `GET /hls?url=<encoded-url>`

Fetches an HLS playlist, rewrites every URI it contains so playback continues through the proxy, and propagates the original query string (e.g. auth tokens) to upstream segment URLs. Non-playlist responses (`.ts` segments, binary) are streamed through unchanged. Playlists larger than 10 MB are passed through without rewriting.

### `GET /media?url=<encoded-url>`

Proxies a single media file. Only `http`/`https` targets whose response has a known media content type (video, audio, image) are served; anything else is rejected with `415`.

## Security notes

- Only `http` and `https` target URLs are accepted; other schemes are rejected with `400`.
- The service is an open proxy by design: any host reachable over HTTP(S) can be fetched through it. If you need to restrict usage, add an allowlist of upstream hosts before deploying publicly.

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
pnpm deploy:cloudflare
```

Configuration lives in `wrangler.toml` (compatibility date, bindings, placement).

### Fastly Compute

```bash
pnpm deploy:fastly
```

Requires the Fastly CLI. The service ID is configured in `fastly.toml`; the CLI will prompt to create a service if it is empty.
