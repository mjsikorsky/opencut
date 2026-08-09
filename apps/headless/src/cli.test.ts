import { describe, expect, test } from "bun:test";

import { parseArgs, parseRangeArg } from "./cli.ts";

/**
 * The Rust CLI always emits these five, in this order, before any optional
 * flags. Anything that breaks the pairing breaks `opencut render` silently,
 * so it is pinned here.
 */
const REQUIRED = [
  "render",
  "doc.json",
  "--output",
  "out.mp4",
  "--crf",
  "18",
  "--preset",
  "medium",
  "--concurrency",
  "1",
];

describe("parseRangeArg", () => {
  test("start:end is split into numbers", () => {
    expect(parseRangeArg("1.5:3")).toEqual({ start: 1.5, end: 3 });
  });

  test("a missing separator is rejected", () => {
    expect(() => parseRangeArg("1.5")).toThrow(/start:end/);
  });

  test("non-numeric bounds are rejected", () => {
    expect(() => parseRangeArg("a:b")).toThrow(/numbers/);
  });

  test("an end before the start is rejected rather than rendering nothing", () => {
    expect(() => parseRangeArg("3:1")).toThrow(/must be after/);
    expect(() => parseRangeArg("2:2")).toThrow(/must be after/);
  });
});

describe("parseArgs", () => {
  test("the argument list the Rust CLI emits parses cleanly", () => {
    const args = parseArgs(REQUIRED);
    expect(args).toMatchObject({
      document: "doc.json",
      output: "out.mp4",
      crf: 18,
      preset: "medium",
      concurrency: 1,
      noAudio: false,
      progress: false,
    });
  });

  test("optional flags are absent unless passed", () => {
    const args = parseArgs(REQUIRED);
    expect(args.fps).toBeUndefined();
    expect(args.range).toBeUndefined();
    expect(args.still).toBeUndefined();
  });

  test("every optional flag round-trips", () => {
    const args = parseArgs([
      ...REQUIRED,
      "--fps",
      "24",
      "--width",
      "1280",
      "--height",
      "720",
      "--range",
      "1:3",
      "--no-audio",
      "--progress",
    ]);
    expect(args.fps).toBe(24);
    expect(args.width).toBe(1280);
    expect(args.height).toBe(720);
    expect(args.range).toEqual({ start: 1, end: 3 });
    expect(args.noAudio).toBe(true);
    expect(args.progress).toBe(true);
  });

  test("a still can be requested at time zero", () => {
    // A falsy-but-valid value is the classic place a parser drops a flag.
    expect(parseArgs([...REQUIRED, "--still", "0"]).still).toBe(0);
  });

  test("a dash means read the document from stdin", () => {
    const args = parseArgs(["render", "-", "--output", "out.mp4"]);
    expect(args.document).toBe("-");
  });

  test("only the render subcommand exists", () => {
    expect(() => parseArgs(["probe", "doc.json"])).toThrow(/unknown command/);
    expect(() => parseArgs([])).toThrow(/unknown command/);
  });

  test("a document path is required", () => {
    expect(() => parseArgs(["render", "--output", "out.mp4"])).toThrow(/document path/);
  });

  test("an output path is required", () => {
    expect(() => parseArgs(["render", "doc.json"])).toThrow(/--output is required/);
  });

  test("a second positional argument is a mistake, not a second document", () => {
    expect(() => parseArgs(["render", "a.json", "b.json", "--output", "o.mp4"])).toThrow(
      /unexpected argument/,
    );
  });

  test("an unknown option fails loudly instead of being ignored", () => {
    expect(() => parseArgs([...REQUIRED, "--turbo"])).toThrow(/unknown option/);
  });

  test("a flag missing its value is caught", () => {
    expect(() => parseArgs(["render", "doc.json", "--output"])).toThrow(/--output is required/);
    expect(() => parseArgs([...REQUIRED, "--fps"])).toThrow(/--fps needs a value/);
  });

  test("a non-numeric value is caught", () => {
    expect(() => parseArgs([...REQUIRED, "--fps", "fast"])).toThrow(/expects a number/);
  });

  test("concurrency must be a positive integer", () => {
    const withConcurrency = (n: string) =>
      parseArgs(["render", "doc.json", "--output", "o.mp4", "--concurrency", n]);
    expect(withConcurrency("4").concurrency).toBe(4);
    expect(() => withConcurrency("0")).toThrow(/positive integer/);
    expect(() => withConcurrency("2.5")).toThrow(/positive integer/);
    expect(() => withConcurrency("-1")).toThrow(/positive integer/);
  });

  test("defaults match the Rust side so a direct invocation behaves the same", () => {
    const args = parseArgs(["render", "doc.json", "--output", "out.mp4"]);
    expect(args.crf).toBe(18);
    expect(args.preset).toBe("medium");
    expect(args.concurrency).toBe(1);
  });
});
