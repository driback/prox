import { describe, expect, it } from "vitest";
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
});
