import { describe, expect, test } from "bun:test";

import { clampSeekTime, isAtTime } from "./media.ts";

describe("clampSeekTime", () => {
  test("keeps an in-range time untouched", () => {
    expect(clampSeekTime(1.5, 10)).toBe(1.5);
  });

  test("never seeks exactly to the duration", () => {
    // Landing on `duration` steps past the last frame and leaves the element
    // in an undefined state, so it is nudged back inside.
    const t = clampSeekTime(10, 10);
    expect(t).toBeLessThan(10);
    expect(t).toBeGreaterThan(9.99);
  });

  test("clamps past-the-end reads to the last frame", () => {
    expect(clampSeekTime(99, 10)).toBeLessThan(10);
  });

  test("negative times clamp to the start", () => {
    expect(clampSeekTime(-3, 10)).toBe(0);
  });

  test("an unknown duration passes the request through", () => {
    // Streams report NaN or Infinity before metadata lands; we still have to
    // attempt the seek rather than pinning everything to zero.
    expect(clampSeekTime(4, Number.NaN)).toBe(4);
    expect(clampSeekTime(4, Number.POSITIVE_INFINITY)).toBe(4);
    expect(clampSeekTime(4, 0)).toBe(4);
  });

  test("a non-finite request degrades to the start", () => {
    expect(clampSeekTime(Number.NaN, 10)).toBe(0);
  });
});

describe("isAtTime", () => {
  test("accepts a sub-frame difference", () => {
    expect(isAtTime(1.0, 1.0)).toBe(true);
    expect(isAtTime(1.0 + 1 / 500, 1.0)).toBe(true);
  });

  test("rejects a difference larger than a 240fps frame", () => {
    expect(isAtTime(1.05, 1.0)).toBe(false);
  });
});
