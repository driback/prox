import { createFactory } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ProxyAuthVariables } from "../../signing";
import { parseTargetUrl } from "../../url";
import { processResponseBody } from "./hls.utils";

const MPEGURL_CONTENT_TYPE_REGEX =
  /application\/vnd\.apple\.mpegurl|audio\/mpegurl/iu;

const HLS_CONTENT_TYPES = new Set([
  "video/mp2t",
  "video/mp4",
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "text/vtt",
  "application/octet-stream",
]);

const factory = createFactory<{ Variables: ProxyAuthVariables }>();

const sanitizeContentType = (
  isM3u8: boolean,
  contentType: string,
  upstreamType: string | undefined
): string =>
  isM3u8 || HLS_CONTENT_TYPES.has(upstreamType || "")
    ? contentType
    : "application/octet-stream";

const buildHlsHeaders = (
  upstream: Response,
  responseContentType: string,
  isM3u8: boolean
): Headers => {
  const headers = new Headers({
    "Content-Type": responseContentType,
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range",
    "Content-Disposition": "inline",
    "Accept-Ranges": "bytes",
    Vary: "Origin, Range",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });

  for (const key of ["Content-Range", "Last-Modified", "ETag"]) {
    const value = upstream.headers.get(key);
    if (value) headers.set(key, value);
  }

  const upstreamEncoding = upstream.headers.get("Content-Encoding");
  const upstreamLen = upstream.headers.get("Content-Length");

  if (!isM3u8 && upstreamLen && !upstreamEncoding) {
    headers.set("Content-Length", upstreamLen);
  }

  return headers;
};

export const HlsController = factory.createHandlers(async (c) => {
  const rawUrl = c.req.query("url");
  if (!rawUrl) return c.text("No URL provided", 400);

  const targetUrl = parseTargetUrl(rawUrl);
  if (!targetUrl) {
    return c.text("Invalid URL provided", 400);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  try {
    const requestHeaders = new Headers();
    const range = c.req.header("range");
    const userAgent = c.req.header("user-agent");

    if (range) requestHeaders.set("Range", range);
    requestHeaders.set(
      "User-Agent",
      userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
    );
    requestHeaders.set("Referer", targetUrl.origin);

    const upstream = await fetch(targetUrl.href, {
      signal: controller.signal,
      headers: requestHeaders,
      redirect: "follow",
    });

    clearTimeout(timeout);

    if (!upstream.ok) {
      return c.text(
        upstream.statusText,
        upstream.status as ContentfulStatusCode
      );
    }

    const finalUrl = upstream.url || targetUrl.href;
    const upstreamType = upstream.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();

    const isM3u8 =
      new URL(finalUrl).pathname.endsWith(".m3u8") ||
      (upstreamType !== undefined &&
        MPEGURL_CONTENT_TYPE_REGEX.test(upstreamType));

    const contentType = isM3u8
      ? "application/vnd.apple.mpegurl"
      : upstreamType || "video/mp2t";

    const responseContentType = sanitizeContentType(
      isM3u8,
      contentType,
      upstreamType
    );
    const headers = buildHlsHeaders(upstream, responseContentType, isM3u8);

    const stream = processResponseBody(
      upstream,
      contentType,
      finalUrl,
      c.get("rewriteAuth")
    );

    return new Response(stream, {
      status: upstream.status as 200 | 206,
      headers,
    });
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof DOMException && err.name === "AbortError") {
      return c.text("Timeout", 504);
    }
    return c.text("Proxy Error", 502);
  }
});
