import type { MiddlewareHandler } from "hono";

const safeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) {
    return false;
  }

  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    // biome-ignore lint/suspicious/noBitwiseOperators: constant-time comparison requires XOR
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
};

export const apiKeyAuth: MiddlewareHandler = async (c, next) => {
  const env = c.env as { API_KEY?: string } | undefined;
  const apiKey = env?.API_KEY;

  const provided = c.req.header("x-api-key") ?? c.req.query("key");
  const authorized =
    Boolean(apiKey) &&
    Boolean(provided) &&
    safeEqual(provided ?? "", apiKey ?? "");

  if (!apiKey || authorized) {
    await next();
    return;
  }

  return c.text("Unauthorized", 401);
};
