import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app";

const signingEnv = { SIGNING_SECRET: "sign-secret" };
const apiKeyEnv = { API_KEY: "secret-key" };

interface FetchEnvelope {
  body: string;
  bodyEncoding: string;
  contentType: string | null;
  headers: Record<string, string>;
  setCookie: string[];
  status: number;
  statusText: string;
  url: string;
}

const postFetch = (
  payload: unknown,
  headers: Record<string, string> = {},
  env: Record<string, unknown> = signingEnv
) =>
  app.request(
    "/fetch",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    },
    env
  );

const authed = { "X-Signing-Secret": "sign-secret" };

const stubFetch = (response: Response) => {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /fetch auth", () => {
  const payload = { url: "https://api.example.com/data" };

  it("fails closed when no secret is configured", async () => {
    const fetchMock = stubFetch(new Response("{}"));
    const res = await postFetch(payload, authed, {});
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects missing and wrong secrets", async () => {
    const fetchMock = stubFetch(new Response("{}"));
    const missing = await postFetch(payload);
    const wrong = await postFetch(payload, {
      "X-Signing-Secret": "wrong-secret",
    });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a correct secret sent as ?key=", async () => {
    const fetchMock = stubFetch(new Response("{}"));
    const res = await app.request(
      "/fetch?key=sign-secret",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      signingEnv
    );
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts X-API-Key when API_KEY is configured", async () => {
    stubFetch(Response.json({ ok: true }));
    const res = await postFetch(
      payload,
      { "X-API-Key": "secret-key" },
      apiKeyEnv
    );
    expect(res.status).toBe(200);
  });
});

describe("POST /fetch egress", () => {
  it("fetches a general https target and returns the JSON envelope", async () => {
    const upstreamHeaders = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "X-Upstream": "yes",
    });
    upstreamHeaders.append("Set-Cookie", "session=abc; Path=/; HttpOnly");
    upstreamHeaders.append("Set-Cookie", "msToken=xyz; Path=/; Secure");
    const fetchMock = stubFetch(
      new Response(JSON.stringify({ items: [1, 2] }), {
        status: 200,
        headers: upstreamHeaders,
      })
    );

    const res = await postFetch(
      {
        url: "https://www.tiktok.com/api/post/item_list/?cursor=0",
        method: "GET",
        headers: {
          Cookie: "msToken=old",
          "User-Agent": "test-agent",
          // Must be dropped, never leaked upstream:
          "X-Signing-Secret": "sign-secret",
          Host: "evil.example.com",
          "CF-Connecting-IP": "203.0.113.9",
        },
      },
      authed
    );

    expect(res.status).toBe(200);
    const envelope = (await res.json()) as FetchEnvelope;
    expect(envelope.status).toBe(200);
    expect(envelope.contentType).toContain("application/json");
    expect(envelope.bodyEncoding).toBe("text");
    expect(JSON.parse(envelope.body)).toEqual({ items: [1, 2] });
    expect(envelope.headers["x-upstream"]).toBe("yes");
    expect(envelope.headers["set-cookie"]).toBeUndefined();
    expect(envelope.setCookie).toEqual([
      "session=abc; Path=/; HttpOnly",
      "msToken=xyz; Path=/; Secure",
    ]);

    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(
      "https://www.tiktok.com/api/post/item_list/?cursor=0"
    );
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    const sent = new Headers(init.headers);
    expect(sent.get("cookie")).toBe("msToken=old");
    expect(sent.get("user-agent")).toBe("test-agent");
    expect(sent.get("x-signing-secret")).toBeNull();
    expect(sent.get("host")).toBeNull();
    expect(sent.get("cf-connecting-ip")).toBeNull();
  });

  it("forwards method and text body, preserves upstream error status", async () => {
    const fetchMock = stubFetch(
      new Response(JSON.stringify({ error: "nope" }), {
        status: 403,
        statusText: "Forbidden",
        headers: { "Content-Type": "application/json" },
      })
    );
    const res = await postFetch(
      {
        url: "https://api.example.com/submit",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      },
      authed
    );
    // The envelope itself succeeds; the upstream status rides inside it.
    expect(res.status).toBe(200);
    const envelope = (await res.json()) as FetchEnvelope;
    expect(envelope.status).toBe(403);
    expect(JSON.parse(envelope.body)).toEqual({ error: "nope" });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
  });

  it("decodes bodyBase64 and encodes binary responses as base64", async () => {
    const fetchMock = stubFetch(
      new Response(new Uint8Array([0, 159, 146, 150]), {
        headers: { "Content-Type": "application/octet-stream" },
      })
    );
    const res = await postFetch(
      {
        url: "https://api.example.com/binary",
        method: "PUT",
        bodyBase64: btoa("hello"),
      },
      authed
    );
    expect(res.status).toBe(200);
    const envelope = (await res.json()) as FetchEnvelope;
    expect(envelope.bodyEncoding).toBe("base64");
    expect([...atob(envelope.body)].map((char) => char.charCodeAt(0))).toEqual([
      0, 159, 146, 150,
    ]);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect([...(init.body as Uint8Array)]).toEqual([
      ...new TextEncoder().encode("hello"),
    ]);
  });

  it("returns redirects to the caller by default with Set-Cookie", async () => {
    const upstreamHeaders = new Headers({
      Location: "https://api.example.com/elsewhere",
    });
    upstreamHeaders.append("Set-Cookie", "hop=1; Path=/");
    stubFetch(new Response(null, { status: 302, headers: upstreamHeaders }));
    const res = await postFetch(
      { url: "https://api.example.com/redirect" },
      authed
    );
    expect(res.status).toBe(200);
    const envelope = (await res.json()) as FetchEnvelope;
    expect(envelope.status).toBe(302);
    expect(envelope.headers.location).toBe("https://api.example.com/elsewhere");
    expect(envelope.setCookie).toEqual(["hop=1; Path=/"]);
    expect(envelope.body).toBe("");
  });

  it("maps upstream network failure to 502", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("connection reset"))
    );
    const res = await postFetch(
      { url: "https://api.example.com/down" },
      authed
    );
    expect(res.status).toBe(502);
  });
});

describe("POST /fetch validation", () => {
  it("rejects non-https, credentialed and non-public targets", async () => {
    const fetchMock = stubFetch(new Response("{}"));
    const targets = [
      "http://api.example.com/data",
      "https://user:pass@api.example.com/data",
      "https://localhost/data",
      "https://service.local/data",
      "https://metadata.internal/data",
      "https://intranet/data",
      "https://127.0.0.1/data",
      "https://10.0.0.5/data",
      "https://172.16.0.5/data",
      "https://192.168.1.5/data",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/data",
      "https://[fe80::1]/data",
      "not-a-url",
    ];
    const responses = await Promise.all(
      targets.map((url) => postFetch({ url }, authed))
    );
    for (const [index, res] of responses.entries()) {
      expect(res.status, targets[index]).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows a public IP literal target", async () => {
    stubFetch(
      new Response("ok", { headers: { "Content-Type": "text/plain" } })
    );
    const res = await postFetch({ url: "https://203.0.114.10/data" }, authed);
    expect(res.status).toBe(200);
  });

  it("rejects invalid method, body combinations and malformed JSON", async () => {
    const fetchMock = stubFetch(new Response("{}"));
    const cases: unknown[] = [
      { url: "https://api.example.com/", method: "CONNECT" },
      { url: "https://api.example.com/", method: "GET", body: "x" },
      {
        url: "https://api.example.com/",
        method: "POST",
        body: "x",
        bodyBase64: btoa("x"),
      },
      { url: "https://api.example.com/", method: "POST", bodyBase64: "!!" },
      { url: "https://api.example.com/", redirect: "sometimes" },
      { url: "https://api.example.com/", timeoutMs: 5 },
      { method: "GET" },
    ];
    const responses = await Promise.all(
      cases.map((payload) => postFetch(payload, authed))
    );
    for (const res of responses) {
      expect(res.status).toBe(400);
    }
    const malformed = await postFetch("{not json", authed);
    expect(malformed.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is covered by the per-IP rate limiter", async () => {
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const fetchMock = stubFetch(new Response("{}"));
    const res = await postFetch(
      { url: "https://api.example.com/data" },
      { ...authed, "cf-connecting-ip": "203.0.113.7" },
      { ...signingEnv, IP_RATE_LIMITER: ipLimiter }
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
