interface UrlParts {
  baseUrl: string;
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

export const createProxyUrl = (target: string): string =>
  `${REWRITE_PREFIX}${encodeURIComponent(target)}`;

export const extractUrlParts = (finalUrl: string): UrlParts => {
  try {
    const url = new URL(finalUrl);
    const pathname = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    return {
      baseUrl: `${url.origin}${pathname}`,
      search: url.search,
    };
  } catch {
    return { baseUrl: "", search: "" };
  }
};

export const buildCompleteUrl = (lineUri: string, parts: UrlParts): string => {
  let resolvedUrl: string;

  const isAbsolute =
    lineUri.startsWith("h") &&
    (lineUri.startsWith("https://") || lineUri.startsWith("http://"));

  if (isAbsolute) {
    resolvedUrl = lineUri;
  } else {
    const firstChar = lineUri.charCodeAt(0);

    if (firstChar === 47 || firstChar === 46) {
      try {
        resolvedUrl = new URL(lineUri, parts.baseUrl).href;
      } catch {
        resolvedUrl = lineUri;
      }
    } else {
      resolvedUrl = parts.baseUrl + lineUri;
    }
  }

  if (parts.search) {
    try {
      const url = new URL(resolvedUrl);
      const params = new URLSearchParams(parts.search);
      for (const [key, value] of params) {
        if (!url.searchParams.has(key)) {
          url.searchParams.set(key, value);
        }
      }
      resolvedUrl = url.href;
    } catch {
      return resolvedUrl;
    }
  }

  return resolvedUrl;
};

const processLine = (line: string, parts: UrlParts): string => {
  if (!line) return line;

  const cleanLine = line.trim();
  if (!cleanLine) return line;

  if (cleanLine.charCodeAt(0) === 35) {
    if (!cleanLine.includes("URI=")) {
      return cleanLine;
    }

    return cleanLine.replace(GENERIC_URI_REGEX, (_, uri) => {
      const fullUrl = buildCompleteUrl(uri, parts);
      return `URI="${createProxyUrl(fullUrl)}"`;
    });
  }

  return createProxyUrl(buildCompleteUrl(cleanLine, parts));
};

const createHlsTransformer = (parts: UrlParts) => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });

      let boundary = buffer.indexOf("\n");
      while (boundary !== -1) {
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);

        const processed = processLine(line, parts);
        controller.enqueue(encoder.encode(`${processed}\n`));

        boundary = buffer.indexOf("\n");
      }
    },
    flush(controller) {
      if (buffer) {
        const processed = processLine(buffer, parts);
        controller.enqueue(encoder.encode(processed));
      }
    },
  });
};

export const processResponseBody = (
  response: Response,
  contentType: string,
  finalUrl: string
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
  return stream.pipeThrough(createHlsTransformer(urlParts));
};
