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
});

describe("createProxyUrl", () => {
  it("encodes the target url", () => {
    expect(createProxyUrl("https://example.com/a b.m3u8")).toBe(
      "/hls?url=https%3A%2F%2Fexample.com%2Fa%20b.m3u8"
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
