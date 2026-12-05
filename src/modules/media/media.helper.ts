import { MAX_FILE_SIZE } from "./media.constant";

const createCountingStream = (
  maxBytes: number
): TransformStream<Uint8Array, Uint8Array> => {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new RangeError("File too large"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
};

export const processResponseBody = (
  response: Response,
  maxBytes: number = MAX_FILE_SIZE
): ReadableStream<Uint8Array> => {
  const stream = response.body;
  if (!stream) {
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }
  return stream.pipeThrough(createCountingStream(maxBytes));
};
