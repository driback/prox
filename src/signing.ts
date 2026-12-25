export type ProxyType = "hls" | "media";

const PADDING_REGEX = /[=]+$/u;

// How rewritten HLS URIs authenticate back to this proxy: a signed exp/sig
// pair when signing is active, or the legacy static key otherwise.
export type RewriteAuth =
  | { kind: "key"; apiKey: string }
  | { kind: "signed"; secret: string; exp: number };

export interface ProxyAuthVariables {
  rewriteAuth?: RewriteAuth;
}

// A signature may not be valid for more than 24h into the future, so a
// leaked URL cannot be minted with an absurd expiry.
export const MAX_EXP_AHEAD_SECONDS = 24 * 3600;

// Rewritten URIs minted for header-authenticated requests stay valid 6-7h:
// expiry is bucketed to the next hour boundary after +6h, matching mavesx.
const REWRITE_TTL_SECONDS = 6 * 3600;

export const rewriteExpiry = (nowSeconds: number): number =>
  Math.ceil((nowSeconds + REWRITE_TTL_SECONDS) / 3600) * 3600;

export const safeEqual = (a: string, b: string): boolean => {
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

const base64Url = (bytes: ArrayBuffer): string => {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(PADDING_REGEX, "");
};

// Canonical external-proxy signature, shared verbatim with mavesx:
// HMAC-SHA256 over "v1\n<type>\n<exp>\n<targetUrl>", base64url without
// padding. `target` is the exact string carried by the `url` parameter.
export const signTarget = async (
  secret: string,
  type: ProxyType,
  exp: number,
  target: string
): Promise<string> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`v1\n${type}\n${exp}\n${target}`)
  );
  return base64Url(signature);
};

const EXP_REGEX = /^\d+$/u;

export const parseExp = (raw: string | undefined): number | null => {
  if (!(raw && EXP_REGEX.test(raw))) {
    return null;
  }
  const exp = Number(raw);
  return Number.isSafeInteger(exp) ? exp : null;
};

export const verifySignedRequest = async (
  secret: string,
  type: ProxyType,
  expRaw: string | undefined,
  sig: string | undefined,
  target: string,
  nowSeconds: number
): Promise<number | null> => {
  const exp = parseExp(expRaw);
  if (exp === null || !sig) {
    return null;
  }
  if (exp <= nowSeconds || exp > nowSeconds + MAX_EXP_AHEAD_SECONDS) {
    return null;
  }
  const expected = await signTarget(secret, type, exp, target);
  return safeEqual(sig, expected) ? exp : null;
};
