import { createFactory } from "hono/factory";

// General-purpose authenticated egress: POST /fetch (auth lives in
// middleware/api-key.ts and fails closed). Server-to-server callers send
// one JSON envelope describing the upstream request and always get one
// JSON envelope back, so upstream status, multi-value Set-Cookie and
// binary bodies survive the hop without streaming or header ambiguity.
// This is deliberately not a browser-facing or anonymous proxy.

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB, request and response
const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_HEADERS = 100;

const ALLOWED_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

// Never forwarded upstream: hop-by-hop headers, the proxy's own auth
// headers (the shared secret must not leak to the target), and client-IP
// headers a caller could use to spoof identity through the egress.
const BLOCKED_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-api-key",
  "x-signing-secret",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);
const BLOCKED_REQUEST_PREFIXES = ["cf-", "proxy-"];

// Dropped from the response envelope: set-cookie is returned separately
// as an array, and length/encoding no longer describe the re-encoded
// body the caller receives.
const BLOCKED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/u;
const IPV4_PART_REGEX = /^\d{1,3}$/u;
const IPV6_BRACKET_REGEX = /^\[|\]$/gu;
const IPV4_MAPPED_REGEX = /::(?:ffff:)?(?<ipv4>\d+\.\d+\.\d+\.\d+)$/u;
const TRAILING_DOT_REGEX = /\.$/u;
const CHARSET_REGEX = /charset=(?<charset>[^;]+)/iu;
const QUOTE_REGEX = /^"|"$/gu;
const CRLF_REGEX = /[\r\n]/u;

interface FetchRequestBody {
  body?: unknown;
  bodyBase64?: unknown;
  headers?: unknown;
  method?: unknown;
  redirect?: unknown;
  timeoutMs?: unknown;
  url?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// --- SSRF guard -------------------------------------------------------
// No host allowlist (callers may fetch any public HTTPS target), but the
// obvious non-public destinations are rejected before fetch. Hostnames
// are not DNS-resolved here: the Workers fetch platform is the boundary
// for names that resolve to non-public addresses, and authentication is
// the primary control. Redirects default to "manual" so a public target
// cannot bounce the egress somewhere else unobserved.

const isPrivateIpv4 = (host: string): boolean | null => {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !IPV4_PART_REGEX.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) {
    return null;
  }
  const [a = 0, b = 0, c = 0] = octets;
  return (
    a === 0 || // "this host" / unspecified
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && c === 0) || // IETF special registry
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast + reserved + broadcast
  );
};

const isPrivateIpv6 = (host: string): boolean => {
  const addr = host.replace(IPV6_BRACKET_REGEX, "").toLowerCase();
  if (addr === "::" || addr === "::1") {
    return true;
  }
  // IPv4-mapped / compatible forms defer to the IPv4 check.
  const mapped = addr.match(IPV4_MAPPED_REGEX)?.groups?.ipv4;
  if (mapped) {
    return isPrivateIpv4(mapped) ?? true;
  }
  const first = addr.split(":")[0] ?? "";
  const firstValue = Number.parseInt(first || "0", 16);
  return (
    (firstValue >= 0xfe_80 && firstValue <= 0xfe_bf) || // fe80::/10 link-local
    (firstValue >= 0xfc_00 && firstValue <= 0xfd_ff) || // fc00::/7 unique-local
    firstValue >= 0xff_00 || // ff00::/8 multicast
    addr.startsWith("2001:db8:") || // documentation
    addr.startsWith("2001:db8::")
  );
};

const parseFetchTarget = (raw: unknown): URL | null => {
  if (typeof raw !== "string" || !raw) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(TRAILING_DOT_REGEX, "");
  if (!host) {
    return null;
  }
  if (host.startsWith("[")) {
    return isPrivateIpv6(host) ? null : url;
  }
  const ipv4 = isPrivateIpv4(host);
  if (ipv4 !== null) {
    return ipv4 ? null : url;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !host.includes(".") // single-label names are intranet, not public
  ) {
    return null;
  }
  return url;
};

// --- Body codecs ------------------------------------------------------

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x80_00;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

const base64ToBytes = (value: string): Uint8Array | null => {
  if (!BASE64_REGEX.test(value) || value.length % 4 !== 0) {
    return null;
  }
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
};

const TEXTUAL_CONTENT_TYPES = new Set([
  "application/javascript",
  "application/json",
  "application/x-www-form-urlencoded",
  "application/xml",
  "application/xhtml+xml",
]);

const isTextual = (contentType: string | null): boolean => {
  if (!contentType) {
    return false;
  }
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    mime.startsWith("text/") ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml") ||
    TEXTUAL_CONTENT_TYPES.has(mime)
  );
};

const decodeText = (
  bytes: Uint8Array,
  contentType: string | null
): string | null => {
  const charset = contentType
    ?.match(CHARSET_REGEX)
    ?.groups?.charset?.trim()
    .replace(QUOTE_REGEX, "");
  try {
    return new TextDecoder(charset || "utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
  } catch {
    return null;
  }
};

// --- Request validation ----------------------------------------------

const isBlockedRequestHeader = (lower: string): boolean =>
  BLOCKED_REQUEST_HEADERS.has(lower) ||
  BLOCKED_REQUEST_PREFIXES.some((prefix) => lower.startsWith(prefix));

const appendHeaderValues = (
  headers: Headers,
  name: string,
  value: unknown
): boolean => {
  const values = Array.isArray(value) ? value : [value];
  for (const entry of values) {
    if (typeof entry !== "string" || CRLF_REGEX.test(entry)) {
      return false;
    }
    try {
      headers.append(name, entry);
    } catch {
      return false;
    }
  }
  return true;
};

const buildRequestHeaders = (raw: unknown): Headers | null => {
  const headers = new Headers();
  if (raw === undefined) {
    return headers;
  }
  if (!isRecord(raw) || Object.keys(raw).length > MAX_HEADERS) {
    return null;
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!HEADER_NAME_REGEX.test(name)) {
      return null;
    }
    // Blocked headers are dropped, not an error: callers may pass a
    // captured header set verbatim.
    if (isBlockedRequestHeader(name.toLowerCase())) {
      continue;
    }
    if (!appendHeaderValues(headers, name, value)) {
      return null;
    }
  }
  return headers;
};

interface ValidFetchRequest {
  body: string | Uint8Array | undefined;
  headers: Headers;
  method: string;
  redirect: "error" | "follow" | "manual";
  target: URL;
  timeoutMs: number;
}

type Validation =
  | { ok: true; value: ValidFetchRequest }
  | { error: string; ok: false; status: 400 | 413 };

const invalid = (error: string, status: 400 | 413 = 400): Validation => ({
  error,
  ok: false,
  status,
});

const parseRequestBody = (
  payload: FetchRequestBody,
  method: string
): { body: string | Uint8Array | undefined } | Validation => {
  if (payload.body !== undefined && payload.bodyBase64 !== undefined) {
    return invalid("Send body or bodyBase64, not both");
  }
  let body: string | Uint8Array | undefined;
  if (typeof payload.body === "string") {
    ({ body } = payload as { body: string });
  } else if (payload.body !== undefined && payload.body !== null) {
    return invalid("Invalid body");
  }
  if (typeof payload.bodyBase64 === "string") {
    const decoded = base64ToBytes(payload.bodyBase64);
    if (!decoded) {
      return invalid("Invalid bodyBase64");
    }
    body = decoded;
  } else if (payload.bodyBase64 !== undefined && payload.bodyBase64 !== null) {
    return invalid("Invalid bodyBase64");
  }
  if (body === undefined) {
    return { body };
  }
  if (method === "GET" || method === "HEAD") {
    return invalid("GET/HEAD requests cannot carry a body");
  }
  const size =
    typeof body === "string"
      ? new TextEncoder().encode(body).length
      : body.length;
  return size > MAX_BODY_BYTES
    ? invalid("Request body too large", 413)
    : { body };
};

const validateRequest = (payload: FetchRequestBody): Validation => {
  const target = parseFetchTarget(payload.url);
  if (!target) {
    return invalid("Invalid URL provided");
  }
  const method =
    typeof payload.method === "string" ? payload.method.toUpperCase() : "GET";
  if (!ALLOWED_METHODS.has(method)) {
    return invalid("Invalid method");
  }
  const redirect = payload.redirect === undefined ? "manual" : payload.redirect;
  if (redirect !== "manual" && redirect !== "follow" && redirect !== "error") {
    return invalid("Invalid redirect mode");
  }
  const timeoutMs =
    payload.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : payload.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < MIN_TIMEOUT_MS ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    return invalid("Invalid timeoutMs");
  }
  const headers = buildRequestHeaders(payload.headers);
  if (!headers) {
    return invalid("Invalid headers");
  }
  const parsedBody = parseRequestBody(payload, method);
  if ("ok" in parsedBody) {
    return parsedBody;
  }
  return {
    ok: true,
    value: {
      body: parsedBody.body,
      headers,
      method,
      redirect,
      target,
      timeoutMs,
    },
  };
};

const decodeBody = (
  bytes: Uint8Array,
  contentType: string | null
): { body: string; bodyEncoding: "base64" | "text" } => {
  if (bytes.length === 0) {
    return { body: "", bodyEncoding: "text" };
  }
  // Textual bodies (JSON included) travel as text; anything else, or
  // text that does not decode cleanly, travels as base64 so no bytes
  // are silently mangled.
  const text =
    isTextual(contentType) || !contentType
      ? decodeText(bytes, contentType)
      : null;
  return text === null
    ? { body: bytesToBase64(bytes), bodyEncoding: "base64" }
    : { body: text, bodyEncoding: "text" };
};

const buildEnvelope = (
  upstream: Response,
  bytes: Uint8Array,
  target: URL
): Record<string, unknown> => {
  const contentType = upstream.headers.get("content-type");
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!BLOCKED_RESPONSE_HEADERS.has(name.toLowerCase())) {
      headers[name.toLowerCase()] = value;
    }
  });
  const setCookie =
    typeof upstream.headers.getSetCookie === "function"
      ? upstream.headers.getSetCookie()
      : [upstream.headers.get("set-cookie")].filter((value): value is string =>
          Boolean(value)
        );
  return {
    status: upstream.status,
    statusText: upstream.statusText,
    url: upstream.url || target.href,
    headers,
    setCookie,
    contentType,
    ...decodeBody(bytes, contentType),
  };
};

const factory = createFactory();

export const FetchController = factory.createHandlers(async (c) => {
  if (Number(c.req.header("content-length")) > MAX_BODY_BYTES) {
    return c.json({ error: "Request body too large" }, 413);
  }

  let payload: FetchRequestBody;
  try {
    const parsed: unknown = await c.req.json();
    if (!isRecord(parsed)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    payload = parsed;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const validation = validateRequest(payload);
  if (!validation.ok) {
    return c.json({ error: validation.error }, validation.status);
  }
  const { body, headers, method, redirect, target, timeoutMs } =
    validation.value;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(target.href, {
      method,
      headers,
      body,
      redirect,
      signal: controller.signal,
    });
    if (Number(upstream.headers.get("content-length")) > MAX_BODY_BYTES) {
      return c.json({ error: "Upstream response too large" }, 413);
    }
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (bytes.length > MAX_BODY_BYTES) {
      return c.json({ error: "Upstream response too large" }, 413);
    }
    return c.json(buildEnvelope(upstream, bytes, target));
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return c.json({ error: "Upstream request timed out" }, 504);
    }
    console.error("Fetch Proxy Error:", err);
    return c.json({ error: "Proxy Error" }, 502);
  } finally {
    clearTimeout(timeout);
  }
});
