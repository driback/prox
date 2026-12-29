import { describe, expect, it } from "vitest";
import { resolveContentDisposition } from "./media.helper";

describe("media.helper resolveContentDisposition", () => {
  it("passes a valid attachment filename through", () => {
    expect(
      resolveContentDisposition(
        'attachment; filename="raka.plays-20261229-part002.mp4"'
      )
    ).toBe('attachment; filename="raka.plays-20261229-part002.mp4"');
  });

  it("accepts an unquoted filename and bare attachment", () => {
    expect(resolveContentDisposition("attachment; filename=video.mp4")).toBe(
      'attachment; filename="video.mp4"'
    );
    expect(resolveContentDisposition("attachment")).toBe("attachment");
  });

  it("decodes filename* and emits an ASCII fallback", () => {
    expect(
      resolveContentDisposition("attachment; filename*=UTF-8''r%C3%A9kaman.mp4")
    ).toBe(
      "attachment; filename=\"r_kaman.mp4\"; filename*=UTF-8''r%C3%A9kaman.mp4"
    );
  });

  it("stays inline without an upstream attachment", () => {
    expect(resolveContentDisposition(null)).toBe("inline");
    expect(resolveContentDisposition("inline")).toBe("inline");
    expect(resolveContentDisposition('inline; filename="video.mp4"')).toBe(
      "inline"
    );
  });

  it("strips paths and rejects dangerous filenames", () => {
    expect(
      resolveContentDisposition('attachment; filename="../../etc/passwd"')
    ).toBe('attachment; filename="passwd"');
    expect(
      resolveContentDisposition('attachment; filename="a.mp4\r\nX-Evil: 1"')
    ).toBe("attachment");
    expect(
      resolveContentDisposition(`attachment; filename="${"a".repeat(300)}.mp4"`)
    ).toBe("attachment");
  });
});
