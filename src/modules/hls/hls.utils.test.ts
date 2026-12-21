import { describe, expect, it } from "vitest";
import {
  buildCompleteUrl,
  createProxyUrl,
  extractUrlParts,
  processResponseBody,
} from "./hls.utils";

describe("extractUrlParts", () => {
  it("extracts base url, origin and search", () => {
    expect(
      extractUrlParts("https://example.com/live/master.m3u8?token=abc")
    ).toEqual({
      baseUrl: "https://example.com/live/",
      origin: "https://example.com",
      search: "?token=abc",
    });
  });

  it("returns empty parts for invalid url", () => {
    expect(extractUrlParts("not-a-url")).toEqual({
      baseUrl: "",
      origin: "",
      search: "",
    });
  });

  it("defaults the baseUrl to the origin when the url has no path", () => {
    expect(extractUrlParts("https://example.com?token=abc")).toEqual({
      baseUrl: "https://example.com/",
      origin: "https://example.com",
      search: "?token=abc",
    });
  });

  it("extracts a root-level playlist", () => {
    expect(extractUrlParts("https://cdn.example.com/master.m3u8")).toEqual({
      baseUrl: "https://cdn.example.com/",
      origin: "https://cdn.example.com",
      search: "",
    });
  });
});

describe("createProxyUrl", () => {
  it("encodes the target url", () => {
    expect(createProxyUrl("https://example.com/a b.m3u8")).toBe(
      "/hls?url=https%3A%2F%2Fexample.com%2Fa%20b.m3u8"
    );
  });

  it("appends an encoded api key when provided", () => {
    expect(createProxyUrl("https://example.com/seg.ts", "sec ret&key")).toBe(
      "/hls?url=https%3A%2F%2Fexample.com%2Fseg.ts&key=sec%20ret%26key"
    );
  });

  it("omits the key segment when no key is provided", () => {
    expect(createProxyUrl("https://example.com/seg.ts")).toBe(
      "/hls?url=https%3A%2F%2Fexample.com%2Fseg.ts"
    );
  });
});

describe("buildCompleteUrl", () => {
  const parts = extractUrlParts(
    "https://cdn.example.com/live/master.m3u8?token=abc"
  );

  it("resolves relative segments", () => {
    expect(buildCompleteUrl("chunklist.m3u8", parts)).toBe(
      "https://cdn.example.com/live/chunklist.m3u8?token=abc"
    );
  });

  it("resolves root-relative segments", () => {
    expect(buildCompleteUrl("/static/seg1.ts", parts)).toBe(
      "https://cdn.example.com/static/seg1.ts?token=abc"
    );
  });

  it("resolves protocol-relative segments without cross-origin params", () => {
    expect(buildCompleteUrl("//other.example.com/seg1.ts", parts)).toBe(
      "https://other.example.com/seg1.ts"
    );
  });

  it("keeps same-origin absolute urls and merges missing query params", () => {
    expect(
      buildCompleteUrl("https://cdn.example.com/vod/seg1.ts?sig=xyz", parts)
    ).toBe("https://cdn.example.com/vod/seg1.ts?sig=xyz&token=abc");
  });

  it("does not propagate query params to other origins", () => {
    expect(
      buildCompleteUrl("https://mirror.example.com/seg1.ts?sig=xyz", parts)
    ).toBe("https://mirror.example.com/seg1.ts?sig=xyz");
  });

  it("merges query params for the same origin with a port", () => {
    const ported = extractUrlParts(
      "https://cdn.example.com:8443/live/master.m3u8?token=abc"
    );
    expect(
      buildCompleteUrl("https://cdn.example.com:8443/seg1.ts?sig=xyz", ported)
    ).toBe("https://cdn.example.com:8443/seg1.ts?sig=xyz&token=abc");
  });

  it("does not treat a different port as the same origin", () => {
    const ported = extractUrlParts(
      "https://cdn.example.com:8443/live/master.m3u8?token=abc"
    );
    expect(
      buildCompleteUrl("https://cdn.example.com/seg1.ts?sig=xyz", ported)
    ).toBe("https://cdn.example.com/seg1.ts?sig=xyz");
  });

  it("resolves parent-directory traversal segments", () => {
    expect(buildCompleteUrl("../vod/seg1.ts", parts)).toBe(
      "https://cdn.example.com/vod/seg1.ts?token=abc"
    );
  });

  it("keeps relative urls unresolved when parts are empty", () => {
    const emptyParts = { baseUrl: "", origin: "", search: "" };
    expect(buildCompleteUrl("segment1.ts", emptyParts)).toBe("segment1.ts");
  });

  it("does not duplicate params already present", () => {
    expect(
      buildCompleteUrl("https://cdn.example.com/live/seg1.ts?token=def", parts)
    ).toBe("https://cdn.example.com/live/seg1.ts?token=def");
  });
});

const collectStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = "";
  while (true) {
    // biome-ignore lint/performance/noAwaitInLoops: stream reads must be sequential
    const { done, value } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
  }
  return result;
};

describe("processResponseBody", () => {
  const playlist = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
    "#EXTINF:9.0,",
    "segment1.ts",
    "",
  ].join("\n");

  it("rewrites playlist uris through the proxy", async () => {
    const response = new Response(playlist, {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8?token=abc"
    );

    const output = await collectStream(stream);
    const lines = output.split("\n");

    expect(lines[0]).toBe("#EXTM3U");
    expect(lines[1]).toBe(
      `#EXT-X-KEY:METHOD=AES-128,URI="/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/enc.key?token=abc"
      )}"`
    );
    expect(lines[3]).toBe(
      `/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/segment1.ts?token=abc"
      )}`
    );
  });

  it("passes non-playlist responses through unchanged", async () => {
    const body = "G@#TS binary-ish payload";
    const response = new Response(body, {
      headers: { "Content-Type": "video/mp2t" },
    });
    const stream = processResponseBody(
      response,
      "video/mp2t",
      "https://cdn.example.com/live/segment1.ts"
    );

    await expect(collectStream(stream)).resolves.toBe(body);
  });

  it("returns empty stream for null body", async () => {
    const response = new Response(null, {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8"
    );

    await expect(collectStream(stream)).resolves.toBe("");
  });
});

describe("processResponseBody chunk boundaries", () => {
  const streamOf = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  it("rewrites lines split across many small chunks", async () => {
    const playlist =
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="enc.key"\n#EXTINF:9.0,\nsegment1.ts\n#EXT-X-ENDLIST\n';
    const payload = new TextEncoder().encode(playlist);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < payload.length; i += 7) {
      chunks.push(payload.slice(i, Math.min(i + 7, payload.length)));
    }

    const response = new Response(streamOf(chunks), {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8?token=abc"
    );

    const output = await collectStream(stream);
    expect(output.split("\n")).toEqual([
      "#EXTM3U",
      `#EXT-X-KEY:METHOD=AES-128,URI="/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/enc.key?token=abc"
      )}"`,
      "#EXTINF:9.0,",
      `/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/segment1.ts?token=abc"
      )}`,
      "#EXT-X-ENDLIST",
      "",
    ]);
  });

  it("rewrites an unterminated last line via flush", async () => {
    const response = new Response(
      new TextEncoder().encode("#EXTM3U\nsegment1.ts"),
      { headers: { "Content-Type": "application/vnd.apple.mpegurl" } }
    );
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8"
    );

    const output = await collectStream(stream);
    expect(output.split("\n")).toEqual([
      "#EXTM3U",
      `/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/segment1.ts"
      )}`,
    ]);
  });
});

describe("processResponseBody playlist size cap", () => {
  const playlist = "#EXTM3U\nsegment1.ts\n";

  it("passes playlists over the 10MB cap through without rewriting", async () => {
    const response = new Response(playlist, {
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": String(10 * 1024 * 1024 + 1),
      },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8"
    );

    await expect(collectStream(stream)).resolves.toBe(playlist);
  });

  it("rewrites playlists exactly at the cap", async () => {
    const response = new Response(playlist, {
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": String(10 * 1024 * 1024),
      },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "https://cdn.example.com/live/index.m3u8"
    );

    const output = await collectStream(stream);
    expect(output).toBe(
      `#EXTM3U\n/hls?url=${encodeURIComponent(
        "https://cdn.example.com/live/segment1.ts"
      )}\n`
    );
  });
});

describe("processResponseBody invalid final url", () => {
  it("skips rewriting when the final url cannot be parsed", async () => {
    const playlist = "#EXTM3U\nsegment1.ts\n";
    const response = new Response(playlist, {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    const stream = processResponseBody(
      response,
      "application/vnd.apple.mpegurl",
      "not-a-url"
    );

    await expect(collectStream(stream)).resolves.toBe(playlist);
  });
});
