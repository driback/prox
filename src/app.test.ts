import { describe, expect, it, vi } from "vitest";
import { app } from "./app";

describe("GET /", () => {
  it("returns the root text", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("Hono!!");
  });
});

describe("GET /hls", () => {
  it("rejects a missing url", async () => {
    const res = await app.request("/hls");
    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toBe("No URL provided");
  });

  it("rejects an invalid url", async () => {
    const res = await app.request("/hls?url=not-a-url");
    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toBe("Invalid URL provided");
  });

  it("rejects non-http(s) schemes", async () => {
    const schemes = [
      "javascript:alert(1)",
      "ftp://host/file",
      "file:///etc/passwd",
    ];
    const responses = await Promise.all(
      schemes.map((scheme) =>
        app.request(`/hls?url=${encodeURIComponent(scheme)}`)
      )
    );
    const bodies = await Promise.all(responses.map((res) => res.text()));

    for (const [index, res] of responses.entries()) {
      expect(res.status).toBe(400);
      expect(bodies[index]).toBe("Invalid URL provided");
    }
  });
});

describe("GET /media", () => {
  it("rejects a missing url", async () => {
    const res = await app.request("/media");
    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toBe("No URL provided");
  });

  it("rejects non-http(s) schemes", async () => {
    const res = await app.request(
      `/media?url=${encodeURIComponent("file:///etc/passwd")}`
    );
    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toBe("Invalid URL provided");
  });

  it("rejects an invalid url", async () => {
    const res = await app.request("/media?url=not-a-url");
    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toBe("Invalid URL provided");
  });
});

describe("content-type sanitization", () => {
  it("serves unknown upstream types as octet-stream with nosniff", async () => {
    const upstream = new Response("<script>alert(1)</script>", {
      headers: { "Content-Type": "text/html" },
    });
    const fetchMock = vi.fn().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);

    try {
      const res = await app.request(
        `/hls?url=${encodeURIComponent("https://cdn.example.com/page.html")}`
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps known segment content types", async () => {
    const upstream = new Response(new Uint8Array([71, 64]), {
      headers: { "Content-Type": "video/mp2t" },
    });
    const fetchMock = vi.fn().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);

    try {
      const res = await app.request(
        `/hls?url=${encodeURIComponent("https://cdn.example.com/live/seg1.ts")}`
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("video/mp2t");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("api key auth", () => {
  const env = { API_KEY: "secret-key" };

  it("rejects requests without a key when API_KEY is set", async () => {
    const res = await app.request("/", undefined, env);
    expect(res.status).toBe(401);
    await expect(res.text()).resolves.toBe("Unauthorized");
  });

  it("rejects a wrong key", async () => {
    const res = await app.request("/?key=wrong", undefined, env);
    expect(res.status).toBe(401);
    await expect(res.text()).resolves.toBe("Unauthorized");
  });

  it("accepts the correct key via query param", async () => {
    const res = await app.request("/?key=secret-key", undefined, env);
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("Hono!!");
  });

  it("accepts the correct key via header", async () => {
    const res = await app.request(
      "/",
      { headers: { "X-API-Key": "secret-key" } },
      env
    );
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("Hono!!");
  });

  it("allows requests when API_KEY is not configured", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
  });

  it("serves CORS preflight without a key when API_KEY is set", async () => {
    const res = await app.request(
      "/hls",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://player.example.com",
          "Access-Control-Request-Method": "GET",
        },
      },
      env
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });

  it("propagates the key to rewritten playlist uris", async () => {
    const playlist = "#EXTM3U\n#EXTINF:9.0,\nsegment1.ts\n";
    const upstream = new Response(playlist, {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));

    try {
      const res = await app.request(
        `/hls?key=secret-key&url=${encodeURIComponent(
          "https://cdn.example.com/live/index.m3u8"
        )}`,
        undefined,
        env
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body.split("\n")).toEqual([
        "#EXTM3U",
        "#EXTINF:9.0,",
        `/hls?url=${encodeURIComponent(
          "https://cdn.example.com/live/segment1.ts"
        )}&key=${encodeURIComponent("secret-key")}`,
        "",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("encodes keys with special characters when propagating", async () => {
    const playlist = "#EXTM3U\nsegment1.ts\n";
    const upstream = new Response(playlist, {
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));

    try {
      const res = await app.request(
        `/hls?key=${encodeURIComponent(
          "sec ret&key"
        )}&url=${encodeURIComponent("https://cdn.example.com/live/index.m3u8")}`,
        undefined,
        { API_KEY: "sec ret&key" }
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body.split("\n")[1]).toBe(
        `/hls?url=${encodeURIComponent(
          "https://cdn.example.com/live/segment1.ts"
        )}&key=${encodeURIComponent("sec ret&key")}`
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
