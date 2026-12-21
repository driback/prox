import { describe, expect, it } from "vitest";
import { processResponseBody } from "./media.helper";

const collectStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  while (true) {
    // biome-ignore lint/performance/noAwaitInLoops: stream reads must be sequential
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parts.push(value);
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
};

describe("media.helper processResponseBody", () => {
  it("passes bodies under the limit through unchanged", async () => {
    const body = new Uint8Array([1, 2, 3, 4, 5]);
    const response = new Response(body);
    const stream = processResponseBody(response, 10);

    await expect(collectStream(stream)).resolves.toEqual(body);
  });

  it("enforces the limit across accumulated chunks", async () => {
    const chunks = [
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8]),
      new Uint8Array([9, 10, 11, 12]),
    ];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const response = new Response(source);
    const stream = processResponseBody(response, 10);

    await expect(collectStream(stream)).rejects.toThrow("File too large");
  });

  it("streams chunks up to exactly the limit", async () => {
    const body = new Uint8Array(10);
    const response = new Response(body);
    const stream = processResponseBody(response, 10);

    await expect(collectStream(stream)).resolves.toEqual(body);
  });

  it("returns an empty stream for a null body", async () => {
    const response = new Response(null);
    const stream = processResponseBody(response, 10);

    await expect(collectStream(stream)).resolves.toEqual(new Uint8Array(0));
  });
});
