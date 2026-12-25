import type { MiddlewareHandler } from "hono";
import type { ProxyAuthVariables, ProxyType } from "../signing";
import { rewriteExpiry, safeEqual, verifySignedRequest } from "../signing";

interface ProxyEnv {
  API_KEY?: string;
  SIGNING_SECRET?: string;
}

const proxyTypeForPath = (path: string): ProxyType | null => {
  if (path === "/media") return "media";
  if (path === "/hls") return "hls";
  return null;
};

// Auth for the proxy endpoints.
//
// When SIGNING_SECRET is set, browser-bound /media and /hls requests must
// carry a short-lived exp/sig pair (see signing.ts); the static API key is
// then accepted only via the X-API-Key header for server-to-server calls,
// and a correct ?key= query parameter is rejected. Rewritten HLS URIs are
// signed by the proxy itself.
//
// Without SIGNING_SECRET the previous behaviour is kept exactly: when
// API_KEY is set the key may arrive via header or ?key=, and when neither
// secret is set authentication is disabled (Fastly has no env, so auth
// only applies on Cloudflare).
//
// POST /fetch (general egress) is the exception: it always fails closed.
// It accepts either shared secret in a header — X-Signing-Secret matching
// SIGNING_SECRET (the value server callers already hold for signing), or
// X-API-Key matching API_KEY — never a ?key= query parameter, and it is
// rejected outright when neither secret is configured, so it can never
// become an open proxy on an unauthenticated deployment.
const matchesSecret = (
  provided: string | undefined,
  secret: string | undefined
): boolean =>
  Boolean(secret) &&
  Boolean(provided) &&
  safeEqual(provided ?? "", secret ?? "");

// /fetch accepts either shared secret in its header; see above.
const isFetchAuthorized = (
  headerKey: string | undefined,
  signingHeader: string | undefined,
  apiKey: string | undefined,
  signingSecret: string | undefined
): boolean =>
  matchesSecret(headerKey, apiKey) ||
  matchesSecret(signingHeader, signingSecret);

export const apiKeyAuth: MiddlewareHandler<{
  Variables: ProxyAuthVariables;
}> = async (c, next) => {
  const env = c.env as ProxyEnv | undefined;
  const apiKey = env?.API_KEY;
  const signingSecret = env?.SIGNING_SECRET?.trim() || undefined;
  const type = proxyTypeForPath(c.req.path);

  const headerKey = c.req.header("x-api-key");
  const headerAuthorized = matchesSecret(headerKey, apiKey);

  if (c.req.path === "/fetch") {
    const authorized = isFetchAuthorized(
      headerKey,
      c.req.header("x-signing-secret"),
      apiKey,
      signingSecret
    );
    if (!authorized) {
      return c.text("Unauthorized", 401);
    }
    await next();
    return;
  }

  if (signingSecret && type) {
    if (headerAuthorized) {
      // Server-to-server: rewritten playlist URIs still get signed so a
      // browser can fetch the segments without the static key.
      c.set("rewriteAuth", {
        kind: "signed",
        secret: signingSecret,
        exp: rewriteExpiry(Math.floor(Date.now() / 1000)),
      });
      await next();
      return;
    }

    const exp = await verifySignedRequest(
      signingSecret,
      type,
      c.req.query("exp"),
      c.req.query("sig"),
      c.req.query("url") ?? "",
      Math.floor(Date.now() / 1000)
    );
    if (exp === null) {
      return c.text("Unauthorized", 401);
    }

    c.set("rewriteAuth", { kind: "signed", secret: signingSecret, exp });
    await next();
    return;
  }

  if (!apiKey) {
    // Authentication disabled. Keep the previous rewrite behaviour of
    // propagating a caller-supplied key, if any.
    const queryKey = c.req.query("key");
    if (queryKey) {
      c.set("rewriteAuth", { kind: "key", apiKey: queryKey });
    }
    await next();
    return;
  }

  // Legacy API-key auth. Once signing is active the key is header-only,
  // even on paths without a signable target such as /.
  const queryKey = signingSecret ? undefined : c.req.query("key");
  const provided = headerKey ?? queryKey;
  const authorized = Boolean(provided) && safeEqual(provided ?? "", apiKey);

  if (!authorized) {
    return c.text("Unauthorized", 401);
  }

  if (queryKey) {
    c.set("rewriteAuth", { kind: "key", apiKey: queryKey });
  }
  await next();
};
