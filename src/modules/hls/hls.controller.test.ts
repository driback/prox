import { describe, expect, it, vi } from "vitest";
import { app } from "../../app";

describe("GET /hls upstream errors", () => {
  const hlsUrl = `/hls?url=${encodeURIComponent(
    "https://cdn.example.com/live/missing.m3u8"
  )}`;

  it("passes upstream error statuses through", async () => {
    const upstream = new Response("Not Found", {
      status: 404,
      statusText: "Not Found",
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));
    try {
      const res = await app.request(hlsUrl);
      expect(res.status).toBe(404);
      await expect(res.text()).resolves.toBe("Not Found");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("responds 504 with Timeout on abort", async () => {
    const abortError = new DOMException(
      "The operation was aborted",
      "AbortError"
    );
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));
    try {
      const res = await app.request(hlsUrl);
      expect(res.status).toBe(504);
      await expect(res.text()).resolves.toBe("Timeout");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("responds 502 with a generic message on other fetch failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("ECONNRESET details"))
    );
    try {
      const res = await app.request(hlsUrl);
      expect(res.status).toBe(502);
      await expect(res.text()).resolves.toBe("Proxy Error");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forwards range, user-agent and referer headers upstream", async () => {
    const upstream = new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "video/mp2t" },
    });
    const fetchMock = vi.fn().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await app.request(hlsUrl, {
        headers: {
          Range: "bytes=0-1023",
          "User-Agent": "TestPlayer/1.0",
        },
      });
      expect(res.status).toBe(200);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, options] = fetchMock.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe("https://cdn.example.com/live/missing.m3u8");
      const headers = new Headers(options.headers);
      expect(headers.get("Range")).toBe("bytes=0-1023");
      expect(headers.get("User-Agent")).toBe("TestPlayer/1.0");
      expect(headers.get("Referer")).toBe("https://cdn.example.com");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
