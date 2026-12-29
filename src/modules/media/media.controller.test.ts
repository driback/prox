import { describe, expect, it, vi } from "vitest";
import { app } from "../../app";

const withStubbedFetch = async (
  upstream: Response | Error,
  request: string
): Promise<Response> => {
  const fetchMock = vi
    .fn()
    .mockImplementation(() =>
      upstream instanceof Error
        ? Promise.reject(upstream)
        : Promise.resolve(upstream)
    );
  vi.stubGlobal("fetch", fetchMock);
  try {
    return await app.request(request);
  } finally {
    vi.unstubAllGlobals();
  }
};

describe("GET /media upstream responses", () => {
  const mediaUrl = `/media?url=${encodeURIComponent(
    "https://cdn.example.com/video.mp4"
  )}`;

  it("rejects non-media content types with 415", async () => {
    const upstream = new Response("hello", {
      headers: { "Content-Type": "text/plain" },
    });
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.status).toBe(415);
    await expect(res.text()).resolves.toBe("Unsupported Media Type");
  });

  it("rejects responses without a content type with 415", async () => {
    const upstream = new Response("hello");
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.status).toBe(415);
  });

  it("streams files larger than 1 GB without a 413", async () => {
    const upstream = new Response(new Uint8Array([1]), {
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": String(2 * 1024 * 1024 * 1024),
      },
    });
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(
      String(2 * 1024 * 1024 * 1024)
    );
  });

  it("forwards an upstream attachment disposition for downloads", async () => {
    const upstream = new Response(new Uint8Array([1]), {
      headers: {
        "Content-Type": "video/mp4",
        "Content-Disposition":
          'attachment; filename="raka.plays-20261229-part002.mp4"',
      },
    });
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="raka.plays-20261229-part002.mp4"'
    );
  });

  it("stays inline when upstream sends no attachment", async () => {
    const upstream = new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "video/mp4" },
    });
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.headers.get("Content-Disposition")).toBe("inline");
  });

  it("proxies a valid media response with passthrough headers", async () => {
    const body = new Uint8Array([71, 64]);
    const upstream = new Response(body, {
      status: 206,
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": "2",
        "Accept-Ranges": "bytes",
        "Content-Range": "bytes 0-1/100",
      },
    });
    const res = await withStubbedFetch(upstream, mediaUrl);

    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Content-Range")).toBe("bytes 0-1/100");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe("2");
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=86400, must-revalidate"
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
  });

  it("forwards the range header and target url upstream", async () => {
    const upstream = new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "video/mp4" },
    });
    const fetchMock = vi.fn().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await app.request(mediaUrl, {
        headers: { Range: "bytes=0-1" },
      });
      expect(res.status).toBe(200);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, options] = fetchMock.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe("https://cdn.example.com/video.mp4");
      expect(new Headers(options.headers).get("Range")).toBe("bytes=0-1");
      expect(new Headers(options.headers).get("Accept-Encoding")).toBe(
        "identity"
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns a generic 502 when the upstream fetch fails", async () => {
    const res = await withStubbedFetch(
      new Error("getaddrinfo ENOTFOUND internal-details"),
      mediaUrl
    );

    expect(res.status).toBe(502);
    await expect(res.text()).resolves.toBe("Proxy Error");
  });
});
