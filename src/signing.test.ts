import { describe, expect, it } from "vitest";
import { signTarget, verifySignedRequest } from "./signing";

// Cross-repo test vector, shared verbatim with mavesx: HMAC-SHA256 over
// "v1\n<type>\n<exp>\n<targetUrl>", base64url without padding.
const VECTOR_SECRET = "test-signing-secret";
const VECTOR_EXP = 1_893_456_000;

describe("signTarget test vector", () => {
  it("signs a media target", async () => {
    await expect(
      signTarget(
        VECTOR_SECRET,
        "media",
        VECTOR_EXP,
        "https://cdn.example.com/images/poster.jpg"
      )
    ).resolves.toBe("Lcvc2R7YF3LJo4tNV_cPMrNX69DWiT1c8PZoW9PnC2g");
  });

  it("signs an hls target", async () => {
    await expect(
      signTarget(
        VECTOR_SECRET,
        "hls",
        VECTOR_EXP,
        "https://cdn.example.com/live/index.m3u8?token=abc"
      )
    ).resolves.toBe("qSPz8xXODoskPhLPfIueFf2Muvz204QLpKlhYdL0n9s");
  });
});

describe("verifySignedRequest", () => {
  const now = VECTOR_EXP - 3600;
  const target = "https://cdn.example.com/live/index.m3u8?token=abc";
  const sig = "qSPz8xXODoskPhLPfIueFf2Muvz204QLpKlhYdL0n9s";

  it("accepts a valid signature and returns exp", async () => {
    await expect(
      verifySignedRequest(
        VECTOR_SECRET,
        "hls",
        String(VECTOR_EXP),
        sig,
        target,
        now
      )
    ).resolves.toBe(VECTOR_EXP);
  });

  it("rejects a signature for the other type", async () => {
    await expect(
      verifySignedRequest(
        VECTOR_SECRET,
        "media",
        String(VECTOR_EXP),
        sig,
        target,
        now
      )
    ).resolves.toBeNull();
  });

  it("rejects an expired signature", async () => {
    await expect(
      verifySignedRequest(
        VECTOR_SECRET,
        "hls",
        String(VECTOR_EXP),
        sig,
        target,
        VECTOR_EXP
      )
    ).resolves.toBeNull();
  });

  it("rejects an expiry more than 24h ahead", async () => {
    const exp = now + 24 * 3600 + 1;
    const farSig = await signTarget(VECTOR_SECRET, "hls", exp, target);
    await expect(
      verifySignedRequest(
        VECTOR_SECRET,
        "hls",
        String(exp),
        farSig,
        target,
        now
      )
    ).resolves.toBeNull();
  });

  it("rejects missing or malformed exp/sig", async () => {
    const cases = [
      [undefined, sig],
      [String(VECTOR_EXP), undefined],
      ["not-a-number", sig],
      ["1893456000.5", sig],
      ["-1", sig],
    ] as const;
    await Promise.all(
      cases.map(([expRaw, providedSig]) =>
        expect(
          verifySignedRequest(
            VECTOR_SECRET,
            "hls",
            expRaw,
            providedSig,
            target,
            now
          )
        ).resolves.toBeNull()
      )
    );
  });
});
