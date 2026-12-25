import { describe, expect, it, vi } from "vitest";
import { app } from "./app";

describe("GET /", () => {
  it("returns 404, there is no root page", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(404);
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
    // Auth passed (not 401); the root path itself is 404.
    expect(res.status).toBe(404);
  });

  it("accepts the correct key via header", async () => {
    const res = await app.request(
      "/",
      { headers: { "X-API-Key": "secret-key" } },
      env
    );
    expect(res.status).toBe(404);
  });

  it("allows requests when API_KEY is not configured", async () => {
    const res = await app.request("/media");
    expect(res.status).toBe(400);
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

describe("signed url auth", () => {
  const signingEnv = { API_KEY: "secret-key", SIGNING_SECRET: "sign-secret" };
  const now = () => Math.floor(Date.now() / 1000);

  const signedPath = async (
    type: "hls" | "media",
    target: string,
    exp: number,
    secret = "sign-secret"
  ) => {
    const { signTarget } = await import("./signing");
    const sig = await signTarget(secret, type, exp, target);
    return `/${type}?url=${encodeURIComponent(target)}&exp=${exp}&sig=${sig}`;
  };

  const stubFetch = (response: Response) => {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("accepts a valid signed media url", async () => {
    const target = "https://cdn.example.com/images/poster.jpg";
    const fetchMock = stubFetch(
      new Response(new Uint8Array([255, 216]), {
        headers: { "Content-Type": "image/jpeg" },
      })
    );
    try {
      const res = await app.request(
        await signedPath("media", target, now() + 3600),
        undefined,
        signingEnv
      );
      expect(res.status).toBe(200);
      // Auth params never reach the upstream.
      expect(fetchMock.mock.calls[0]?.[0]).toBe(target);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects unsigned, wrongly signed and tampered requests", async () => {
    const target = "https://cdn.example.com/live/index.m3u8";
    const exp = now() + 3600;
    const valid = await signedPath("hls", target, exp);
    const cases = [
      `/hls?url=${encodeURIComponent(target)}`,
      `/hls?url=${encodeURIComponent(target)}&exp=${exp}`,
      `/hls?url=${encodeURIComponent(target)}&sig=abc`,
      await signedPath("hls", target, exp, "wrong-secret"),
      // Signature minted for media replayed against hls.
      await signedPath("media", target, exp).then((path) =>
        path.replace("/media?", "/hls?")
      ),
      // Target swapped after signing.
      valid.replace(
        encodeURIComponent(target),
        encodeURIComponent("https://cdn.example.com/live/other.m3u8")
      ),
    ];
    const responses = await Promise.all(
      cases.map((path) => app.request(path, undefined, signingEnv))
    );
    for (const res of responses) {
      expect(res.status).toBe(401);
    }
  });

  it("rejects expired and absurdly far expiry", async () => {
    const target = "https://cdn.example.com/live/index.m3u8";
    const paths = await Promise.all(
      [now() - 1, now() + 24 * 3600 + 60].map((exp) =>
        signedPath("hls", target, exp)
      )
    );
    const responses = await Promise.all(
      paths.map((path) => app.request(path, undefined, signingEnv))
    );
    for (const res of responses) {
      expect(res.status).toBe(401);
    }
  });

  it("rejects a correct ?key= once signing is active", async () => {
    const target = "https://cdn.example.com/live/index.m3u8";
    const res = await app.request(
      `/hls?key=secret-key&url=${encodeURIComponent(target)}`,
      undefined,
      signingEnv
    );
    expect(res.status).toBe(401);
  });

  it("accepts the header key server-to-server and signs rewrites", async () => {
    const playlist = "#EXTM3U\n#EXTINF:9.0,\nsegment1.ts\n";
    stubFetch(
      new Response(playlist, {
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      })
    );
    try {
      const res = await app.request(
        `/hls?url=${encodeURIComponent(
          "https://cdn.example.com/live/index.m3u8"
        )}`,
        { headers: { "X-API-Key": "secret-key" } },
        signingEnv
      );
      expect(res.status).toBe(200);
      const line = (await res.text()).split("\n")[2] ?? "";
      expect(line).not.toContain("key=");
      const rewritten = new URL(line, "https://proxy.example.com");
      expect(rewritten.searchParams.get("url")).toBe(
        "https://cdn.example.com/live/segment1.ts"
      );
      const exp = Number(rewritten.searchParams.get("exp"));
      expect(exp).toBeGreaterThan(now() + 3500);
      expect(exp).toBeLessThanOrEqual(now() + 7200);
      expect(rewritten.searchParams.get("sig")).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("signs every rewritten playlist uri with the incoming exp", async () => {
    const { verifySignedRequest } = await import("./signing");
    const target = "https://cdn.example.com/live/master.m3u8?token=up";
    const exp = now() + 3600;
    const playlist = [
      "#EXTM3U",
      '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXT-X-STREAM-INF:BANDWIDTH=800000",
      "variant/index.m3u8",
      "#EXTINF:9.0,",
      "segment1.ts",
      "",
    ].join("\n");
    const fetchMock = stubFetch(
      new Response(playlist, {
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      })
    );
    try {
      const res = await app.request(
        await signedPath("hls", target, exp),
        undefined,
        signingEnv
      );
      expect(res.status).toBe(200);
      // The upstream fetch carries only the target, no exp/sig/key.
      expect(fetchMock.mock.calls[0]?.[0]).toBe(target);

      const body = await res.text();
      expect(body).not.toContain("&key=");
      const rewrittenUris = [...body.matchAll(/\/hls\?url=[^"\s]+/gu)].map(
        (match) => match[0]
      );
      expect(rewrittenUris).toHaveLength(4);
      await Promise.all(
        rewrittenUris.map(async (uri) => {
          const parsed = new URL(uri, "https://proxy.example.com");
          const rewrittenTarget = parsed.searchParams.get("url") ?? "";
          // Upstream playlist query token propagates same-origin, auth
          // params of the incoming request do not leak into the target.
          expect(rewrittenTarget).toContain("token=up");
          expect(rewrittenTarget).not.toContain("sig=");
          expect(parsed.searchParams.get("exp")).toBe(String(exp));
          await expect(
            verifySignedRequest(
              "sign-secret",
              "hls",
              parsed.searchParams.get("exp") ?? undefined,
              parsed.searchParams.get("sig") ?? undefined,
              rewrittenTarget,
              now()
            )
          ).resolves.toBe(exp);
        })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps legacy ?key= auth when SIGNING_SECRET is not set", async () => {
    const res = await app.request("/?key=secret-key", undefined, {
      API_KEY: "secret-key",
    });
    // Auth passed (not 401); the root path itself is 404.
    expect(res.status).toBe(404);
  });

  it("stays open when neither secret is set", async () => {
    const target = "https://cdn.example.com/live/index.m3u8";
    stubFetch(
      new Response("#EXTM3U\nsegment1.ts\n", {
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      })
    );
    try {
      const res = await app.request(`/hls?url=${encodeURIComponent(target)}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(
        `/hls?url=${encodeURIComponent(
          "https://cdn.example.com/live/segment1.ts"
        )}`
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("rate limiting", () => {
  const target = "https://cdn.example.com/poster.jpg?token=upstream-secret";
  const mediaPath = `/media?url=${encodeURIComponent(target)}`;
  const ipHeaders = { "cf-connecting-ip": "203.0.113.7" };

  const stubUpstream = () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response("image", { headers: { "Content-Type": "image/jpeg" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("passes under the limit and keys per IP and per hashed target", async () => {
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const targetLimiter = {
      limit: vi.fn().mockResolvedValue({ success: true }),
    };
    stubUpstream();
    try {
      const res = await app.request(
        mediaPath,
        { headers: ipHeaders },
        {
          IP_RATE_LIMITER: ipLimiter,
          TARGET_RATE_LIMITER: targetLimiter,
        }
      );
      expect(res.status).toBe(200);
      expect(ipLimiter.limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
      const targetKey = targetLimiter.limit.mock.calls[0]?.[0]?.key as string;
      expect(targetKey.startsWith("203.0.113.7:")).toBe(true);
      expect(targetKey).not.toContain("cdn.example.com");
      expect(targetKey).not.toContain("upstream-secret");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns 429 with Retry-After when the per-IP limit is exceeded", async () => {
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const fetchMock = stubUpstream();
    try {
      const res = await app.request(
        mediaPath,
        { headers: ipHeaders },
        {
          IP_RATE_LIMITER: ipLimiter,
        }
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns 429 when the per-target limit is exceeded", async () => {
    const targetLimiter = {
      limit: vi.fn().mockResolvedValue({ success: false }),
    };
    const fetchMock = stubUpstream();
    try {
      const res = await app.request(
        mediaPath,
        { headers: ipHeaders },
        {
          TARGET_RATE_LIMITER: targetLimiter,
        }
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps working without the bindings (Fastly/dev/test)", async () => {
    stubUpstream();
    try {
      const res = await app.request(mediaPath, { headers: ipHeaders });
      expect(res.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("skips limiting without a cf-connecting-ip header", async () => {
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    stubUpstream();
    try {
      const res = await app.request(mediaPath, undefined, {
        IP_RATE_LIMITER: ipLimiter,
      });
      expect(res.status).toBe(200);
      expect(ipLimiter.limit).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails open when the binding errors", async () => {
    const ipLimiter = {
      limit: vi.fn().mockRejectedValue(new Error("binding down")),
    };
    stubUpstream();
    try {
      const res = await app.request(
        mediaPath,
        { headers: ipHeaders },
        {
          IP_RATE_LIMITER: ipLimiter,
        }
      );
      expect(res.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
