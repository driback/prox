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

const processLine = (
  line: string,
  parts: UrlParts,
  searchParams: URLSearchParams,
  apiKey?: string
): string => {
  if (!line) return line;

  const cleanLine = line.trim();
  if (!cleanLine) return line;

  if (cleanLine.charCodeAt(0) === 35) {
    if (!cleanLine.includes("URI=")) {
      return cleanLine;
    }

    return cleanLine.replace(GENERIC_URI_REGEX, (_, uri) => {
      const fullUrl = buildCompleteUrl(uri, parts, searchParams);
      return `URI="${createProxyUrl(fullUrl, apiKey)}"`;
    });
  }

  return createProxyUrl(
    buildCompleteUrl(cleanLine, parts, searchParams),
    apiKey
  );
};

const createHlsTransformer = (parts: UrlParts, apiKey?: string) => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const searchParams = new URLSearchParams(parts.search);
  let buffer = "";

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });

      const lines: string[] = [];
      let start = 0;
      let boundary = buffer.indexOf("\n", start);
      while (boundary !== -1) {
        lines.push(
          processLine(
            buffer.slice(start, boundary),
            parts,
            searchParams,
            apiKey
          )
        );
        start = boundary + 1;
        boundary = buffer.indexOf("\n", start);
      }
      buffer = buffer.slice(start);

      if (lines.length > 0) {
        controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
      }
    },
    flush(controller) {
      if (buffer) {
        const processed = processLine(buffer, parts, searchParams, apiKey);
        controller.enqueue(encoder.encode(processed));
      }
    },
  });
};

export const processResponseBody = (
  response: Response,
  contentType: string,
  finalUrl: string,
  apiKey?: string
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
  return stream.pipeThrough(createHlsTransformer(urlParts, apiKey));
};
