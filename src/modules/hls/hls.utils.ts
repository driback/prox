import type { RewriteAuth } from "../../signing";
import { signTarget } from "../../signing";

interface UrlParts {
  baseUrl: string;
  origin: string;
  search: string;
}

const MPEGURL_REGEX = /mpegurl|m3u8/iu;
const GENERIC_URI_REGEX = /URI\s*=\s*"(?<uri>[^"]+)"/gu;
const REWRITE_PREFIX = "/hls?url=";
const MAX_PLAYLIST_SIZE = 10 * 1024 * 1024;

export const createEmptyStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.close();
    },
  });

export const createProxyUrl = (target: string, apiKey?: string): string =>
  apiKey
    ? `${REWRITE_PREFIX}${encodeURIComponent(target)}&key=${encodeURIComponent(apiKey)}`
    : `${REWRITE_PREFIX}${encodeURIComponent(target)}`;

export const createSignedProxyUrl = (
  target: string,
  exp: number,
  sig: string
): string =>
  `${REWRITE_PREFIX}${encodeURIComponent(target)}&exp=${exp}&sig=${sig}`;

// Every rewritten URI goes back through /hls, so it is signed as type
// "hls" with the expiry of the incoming request. The static key is only
// propagated in the legacy unsigned mode.
const rewriteUri = async (
  target: string,
  auth?: RewriteAuth
): Promise<string> => {
  if (auth?.kind === "signed") {
    const sig = await signTarget(auth.secret, "hls", auth.exp, target);
    return createSignedProxyUrl(target, auth.exp, sig);
  }
  return createProxyUrl(target, auth?.apiKey);
};

export const extractUrlParts = (finalUrl: string): UrlParts => {
  try {
    const url = new URL(finalUrl);
    const pathname = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    return {
      baseUrl: `${url.origin}${pathname}`,
      origin: url.origin,
      search: url.search,
    };
  } catch {
    return { baseUrl: "", origin: "", search: "" };
  }
};

const resolveLineUrl = (lineUri: string, baseUrl: string): string => {
  if (lineUri.startsWith("https://") || lineUri.startsWith("http://")) {
    return lineUri;
  }

  const firstChar = lineUri.charCodeAt(0);
  if (firstChar === 47 || firstChar === 46) {
    try {
      return new URL(lineUri, baseUrl).href;
    } catch {
      return lineUri;
    }
  }

  return baseUrl + lineUri;
};

const applySearchParams = (
  resolvedUrl: string,
  parts: UrlParts,
  searchParams: URLSearchParams
): string => {
  if (!(parts.search && parts.origin)) {
    return resolvedUrl;
  }

  try {
    const url = new URL(resolvedUrl);
    if (url.origin !== parts.origin) {
      return resolvedUrl;
    }
  } catch {
    return resolvedUrl;
  }

  if (!resolvedUrl.includes("?")) {
    return resolvedUrl + parts.search;
  }

  try {
    const url = new URL(resolvedUrl);
    for (const [key, value] of searchParams) {
      if (!url.searchParams.has(key)) {
        url.searchParams.set(key, value);
      }
    }
    return url.href;
  } catch {
    return resolvedUrl;
  }
};

export const buildCompleteUrl = (
  lineUri: string,
  parts: UrlParts,
  searchParams: URLSearchParams = new URLSearchParams(parts.search)
): string =>
  applySearchParams(
    resolveLineUrl(lineUri, parts.baseUrl),
    parts,
    searchParams
  );

const processLine = async (
  line: string,
  parts: UrlParts,
  searchParams: URLSearchParams,
  auth?: RewriteAuth
): Promise<string> => {
  if (!line) return line;

  const cleanLine = line.trim();
  if (!cleanLine) return line;

  if (cleanLine.charCodeAt(0) === 35) {
    if (!cleanLine.includes("URI=")) {
      return cleanLine;
    }

    const matches = [...cleanLine.matchAll(GENERIC_URI_REGEX)];
    const rewritten = await Promise.all(
      matches.map((match) =>
        rewriteUri(
          buildCompleteUrl(match.groups?.uri ?? "", parts, searchParams),
          auth
        )
      )
    );
    let result = "";
    let lastIndex = 0;
    for (const [index, match] of matches.entries()) {
      result += cleanLine.slice(lastIndex, match.index);
      result += `URI="${rewritten[index]}"`;
      lastIndex = match.index + match[0].length;
    }
    return result + cleanLine.slice(lastIndex);
  }

  return rewriteUri(buildCompleteUrl(cleanLine, parts, searchParams), auth);
};

const createHlsTransformer = (parts: UrlParts, auth?: RewriteAuth) => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const searchParams = new URLSearchParams(parts.search);
  let buffer = "";

  return new TransformStream({
    async transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });

      const rawLines: string[] = [];
      let start = 0;
      let boundary = buffer.indexOf("\n", start);
      while (boundary !== -1) {
        rawLines.push(buffer.slice(start, boundary));
        start = boundary + 1;
        boundary = buffer.indexOf("\n", start);
      }
      const lines = await Promise.all(
        rawLines.map((line) => processLine(line, parts, searchParams, auth))
      );
      buffer = buffer.slice(start);

      if (lines.length > 0) {
        controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
      }
    },
    async flush(controller) {
      if (buffer) {
        const processed = await processLine(buffer, parts, searchParams, auth);
        controller.enqueue(encoder.encode(processed));
      }
    },
  });
};

export const processResponseBody = (
  response: Response,
  contentType: string,
  finalUrl: string,
  auth?: RewriteAuth
): ReadableStream<Uint8Array> => {
  const stream = response.body;
  if (!stream) return createEmptyStream();

  if (!MPEGURL_REGEX.test(contentType)) {
    return stream;
  }

  const contentLength = response.headers.get("Content-Length");
  if (contentLength && Number.parseInt(contentLength, 10) > MAX_PLAYLIST_SIZE) {
    return stream;
  }

  const urlParts = extractUrlParts(finalUrl);
  if (!urlParts.baseUrl) {
    return stream;
  }
  return stream.pipeThrough(createHlsTransformer(urlParts, auth));
};
