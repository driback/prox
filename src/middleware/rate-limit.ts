import type { MiddlewareHandler } from "hono";
import type { ProxyAuthVariables } from "../signing";

// Cloudflare Workers Rate Limiting bindings (see wrangler.toml). Both are
// optional: on Fastly, in dev, and in tests they are absent and requests
// pass through untouched, exactly as before.
interface RateLimitEnv {
  IP_RATE_LIMITER?: RateLimit;
  TARGET_RATE_LIMITER?: RateLimit;
}

const RETRY_AFTER_SECONDS = 60;

// The limiter key must not carry the raw target URL (it can embed upstream
// tokens), so key on a truncated SHA-256 of it instead.
const hashTarget = async (target: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(target)
  );
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

// Abuse brake behind authentication: a leaked signed URL can be replayed
// until it expires, so cap how fast one IP can pull through the proxy —
// generously overall (HLS segments plus thumbnail grids are chatty), and
// tighter per IP+target so hotlinking a single file hits the wall first.
// Limits live in wrangler.toml; counters are per Cloudflare location and
// approximate, which is fine for abuse protection.
//
// POST /fetch is covered by the per-IP limiter only: its target lives in
// the JSON body, not the query string, so the per-target limiter (keyed
// on ?url=) does not apply to it.
//
// Runs after apiKeyAuth, so only authenticated requests are counted.
// Without a cf-connecting-ip header (dev/test, non-Cloudflare runtimes)
// there is no trustworthy client identity to key on, so limiting is
// skipped rather than bucketing everyone into one shared key. A binding
// error also fails open: rate limiting must never take playback down.
export const rateLimit: MiddlewareHandler<{
  Variables: ProxyAuthVariables;
}> = async (c, next) => {
  if (
    c.req.path !== "/media" &&
    c.req.path !== "/hls" &&
    c.req.path !== "/fetch"
  ) {
    await next();
    return;
  }

  const env = c.env as RateLimitEnv | undefined;
  const ipLimiter = env?.IP_RATE_LIMITER;
  const targetLimiter = env?.TARGET_RATE_LIMITER;
  if (!(ipLimiter || targetLimiter)) {
    await next();
    return;
  }

  const ip = c.req.header("cf-connecting-ip")?.trim();
  if (!ip) {
    await next();
    return;
  }

  try {
    if (ipLimiter) {
      const { success } = await ipLimiter.limit({ key: ip });
      if (!success) {
        return c.text("Too Many Requests", 429, {
          "Retry-After": String(RETRY_AFTER_SECONDS),
        });
      }
    }

    const target = c.req.query("url") ?? "";
    if (targetLimiter && target) {
      const { success } = await targetLimiter.limit({
        key: `${ip}:${await hashTarget(target)}`,
      });
      if (!success) {
        return c.text("Too Many Requests", 429, {
          "Retry-After": String(RETRY_AFTER_SECONDS),
        });
      }
    }
  } catch {
    // Fail open, see above.
  }

  await next();
};
