import { describe, expect, test } from "bun:test";

import { FrameQueue, FrameSequencer, frameRangeFor } from "./frames.ts";

/** Collects what reaches the encoder, in the order it arrives. */
function recordingSink() {
  const written: number[] = [];
  return {
    written,
    sink: {
      async write(frame: Uint8Array) {
        written.push(frame[0]!);
      },
    },
  };
}

const frame = (marker: number) => new Uint8Array([marker]);

describe("FrameSequencer", () => {
  test("frames arriving in order pass straight through", async () => {
    const { written, sink } = recordingSink();
    const seq = new FrameSequencer(sink);

    await seq.submit(0, frame(0));
    await seq.submit(1, frame(1));
    await seq.submit(2, frame(2));

    expect(written).toEqual([0, 1, 2]);
    seq.assertDrained();
  });

  test("an out-of-order frame waits for the ones before it", async () => {
    const { written, sink } = recordingSink();
    const seq = new FrameSequencer(sink);

    await seq.submit(2, frame(2));
    expect(written).toEqual([]);
    expect(seq.bufferedCount).toBe(1);

    await seq.submit(1, frame(1));
    expect(written).toEqual([]);

    // Frame 0 unblocks all three at once.
    await seq.submit(0, frame(0));
    expect(written).toEqual([0, 1, 2]);
    expect(seq.bufferedCount).toBe(0);
  });

  test("a render can start at a non-zero frame", async () => {
    const { written, sink } = recordingSink();
    const seq = new FrameSequencer(sink, 100);

    await seq.submit(101, frame(101));
    expect(written).toEqual([]);
    await seq.submit(100, frame(100));
    expect(written).toEqual([100, 101]);
  });

  test("concurrent submits never interleave writes", async () => {
    const order: string[] = [];
    const seq = new FrameSequencer({
      async write(f: Uint8Array) {
        order.push(`start:${f[0]}`);
        await new Promise((r) => setTimeout(r, 1));
        order.push(`end:${f[0]}`);
      },
    });

    await Promise.all([seq.submit(1, frame(1)), seq.submit(0, frame(0))]);

    expect(order).toEqual(["start:0", "end:0", "start:1", "end:1"]);
  });

  test("a duplicate frame is a bug, not something to silently accept", async () => {
    const { sink } = recordingSink();
    const seq = new FrameSequencer(sink);
    await seq.submit(5, frame(5));
    await expect(seq.submit(5, frame(5))).rejects.toThrow(/twice/);
  });

  test("a frame the encoder has already passed is rejected", async () => {
    const { sink } = recordingSink();
    const seq = new FrameSequencer(sink);
    await seq.submit(0, frame(0));
    await expect(seq.submit(0, frame(0))).rejects.toThrow(/passed it/);
  });

  test("a missing frame is caught at the end rather than silently dropped", async () => {
    const { sink } = recordingSink();
    const seq = new FrameSequencer(sink);
    await seq.submit(1, frame(1));
    expect(() => seq.assertDrained()).toThrow(/frame 0 never arrived/);
  });

  test("nextIndex tracks what the encoder is waiting for", async () => {
    const { sink } = recordingSink();
    const seq = new FrameSequencer(sink);
    expect(seq.nextIndex).toBe(0);
    await seq.submit(0, frame(0));
    expect(seq.nextIndex).toBe(1);
  });
});

describe("FrameQueue", () => {
  test("indices are handed out once each, then the queue reports empty", () => {
    const queue = new FrameQueue(3, 5);
    expect(queue.total).toBe(3);
    expect([queue.take(), queue.take(), queue.take()]).toEqual([3, 4, 5]);
    expect(queue.take()).toBeNull();
  });

  test("workers pulling in parallel see no duplicates", () => {
    const queue = new FrameQueue(0, 99);
    const taken = new Set<number>();
    for (let worker = 0; worker < 4; worker += 1) {
      for (;;) {
        const index = queue.take();
        if (index === null) break;
        expect(taken.has(index)).toBe(false);
        taken.add(index);
      }
    }
    expect(taken.size).toBe(100);
  });

  test("an inverted range yields nothing instead of looping forever", () => {
    const queue = new FrameQueue(5, 4);
    expect(queue.total).toBe(0);
    expect(queue.take()).toBeNull();
  });
});

describe("frameRangeFor", () => {
  const fps30 = { num: 30, den: 1 };

  test("a two second window at 30fps is frames 0 through 59", () => {
    expect(frameRangeFor(0, 2, fps30)).toEqual({ first: 0, last: 59 });
  });

  test("the window start maps onto its own frame index", () => {
    expect(frameRangeFor(1, 2, fps30)).toEqual({ first: 30, last: 59 });
  });

  test("a partial frame at the end is still rendered", () => {
    // 1.5s of a 30fps timeline is 45 frames: 0 through 44.
    expect(frameRangeFor(0, 1.5, fps30)).toEqual({ first: 0, last: 44 });
    // 1.51s needs one more frame to cover the remainder.
    expect(frameRangeFor(0, 1.51, fps30).last).toBe(45);
  });

  test("float noise does not add a phantom trailing frame", () => {
    // 0.1 * 3 is 0.30000000000000004, which naively ceils to an extra frame.
    expect(frameRangeFor(0, 0.1 + 0.1 + 0.1, fps30).last).toBe(8);
  });

  test("non-integer frame rates are handled as rationals", () => {
    const ntsc = { num: 30000, den: 1001 };
    // 0.999s of NTSC covers 29.94 frames, so 30 frames are needed: 0 to 29.
    expect(frameRangeFor(0, 1000 / 1001, ntsc)).toEqual({ first: 0, last: 29 });
    // A whole second is 29.97 frames, still 30 frames of coverage.
    expect(frameRangeFor(0, 1, ntsc)).toEqual({ first: 0, last: 29 });
    // Exactly 30 frames worth of time must not spill into a 31st.
    expect(frameRangeFor(0, 30 * (1001 / 30000), ntsc)).toEqual({ first: 0, last: 29 });
  });

  test("a zero-length window produces no frames", () => {
    const range = frameRangeFor(1, 1, fps30);
    expect(range.last).toBeLessThan(range.first);
  });
});
