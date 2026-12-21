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

## Known build-time advisories

`pnpm audit` reports `node-tar` advisories from `@fastly/js-compute`'s toolchain dependency. These are accepted: `tar` runs only during local builds to extract Fastly's published toolchain archives over HTTPS, and no patched version (`>=8.0.0`) is compatible with the current toolchain.

## API key

When the `API_KEY` environment variable is set, every request must include the key via the `X-API-Key` header or the `key` query parameter; otherwise the proxy responds with `401`. When the variable is not set, authentication is disabled.

Keys are compared timing-safely. For HLS playback, pass the key as a query parameter (`/hls?key=...&url=...`): the proxy automatically appends it to every rewritten URI in the playlist, so segments and keys authenticate without custom headers.

### Cloudflare Workers

```bash
wrangler secret put API_KEY   # production
```

For local development, create a `.dev.vars` file (gitignored):

```
API_KEY=dev-secret
```

### Fastly Compute

The Fastly Compute runtime does not provide environment variables; authentication only applies on Cloudflare unless the value is provided by the platform integration.

## Security notes

- Only `http` and `https` target URLs are accepted; other schemes are rejected with `400`.
- `/hls` sanitizes upstream content types: unknown types are served as `application/octet-stream` with `X-Content-Type-Options: nosniff`, so upstream HTML can never execute on the proxy domain.
- Query strings from the playlist URL (e.g. auth tokens) are only propagated to rewritten URIs on the same origin; they are never sent to third-party hosts referenced by the playlist.
- Optional API key: set the `API_KEY` environment variable to require authentication on every endpoint (see below).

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
