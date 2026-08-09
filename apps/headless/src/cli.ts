#!/usr/bin/env bun
/**
 * Headless renderer entry point.
 *
 * This is normally invoked by `opencut render`, not by hand, so the argument
 * grammar is fixed by what `crates/opencut-cli/src/render.rs` emits. It is
 * still usable directly, which is handy when debugging a render without
 * rebuilding the Rust binary.
 *
 *   bun run src/cli.ts render doc.json --output out.mp4 --crf 18 \
 *     --preset medium --concurrency 4
 */

import { readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";

import type { Document } from "@opencut/schema";

import { render, type RenderOptions } from "./render.ts";

const USAGE = `opencut-headless render <document.json|-> [options]

Options:
  --output <path>        Output file. Extension picks the container.
  --crf <n>              Quality, lower is better (default 18).
  --preset <name>        x264 preset (default medium).
  --concurrency <n>      Pages rendering in parallel (default 1).
  --fps <n>              Override the document frame rate.
  --width <n>            Override output width.
  --height <n>           Override output height.
  --range <start:end>    Render only this slice, in seconds.
  --still <t>            Render a single frame at time t.
  --no-audio             Skip the audio mix.
  --progress             Emit newline-delimited JSON progress on stderr.
  --help                 Show this message.

Environment:
  OPENCUT_FFMPEG         Path to ffmpeg (default: ffmpeg on PATH).
  OPENCUT_CHROMIUM       Path to a Chromium build to use instead of Playwright's.
`;

/** Parsed argv, before it becomes render options. */
export interface ParsedArgs {
  document: string;
  output: string;
  crf: number;
  preset: string;
  concurrency: number;
  fps?: number;
  width?: number;
  height?: number;
  range?: { start: number; end: number };
  still?: number;
  noAudio: boolean;
  progress: boolean;
}

/** Read a `start:end` pair, which is how the Rust CLI encodes a sub-range. */
export function parseRangeArg(value: string): { start: number; end: number } {
  const parts = value.split(":");
  if (parts.length !== 2) {
    throw new Error(`--range expects start:end, got "${value}"`);
  }
  const start = Number(parts[0]);
  const end = Number(parts[1]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error(`--range values must be numbers, got "${value}"`);
  }
  if (end <= start) {
    throw new Error(`--range end (${end}) must be after start (${start})`);
  }
  return { start, end };
}

function numberArg(flag: string, value: string | undefined): number {
  if (value === undefined) throw new Error(`${flag} needs a value`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${flag} expects a number, got "${value}"`);
  return parsed;
}

/**
 * Parse the argument list.
 *
 * Kept pure so the contract with the Rust side can be asserted in tests
 * instead of discovered when a render silently ignores a flag.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command !== "render") {
    throw new Error(`unknown command "${command ?? ""}". Expected: render`);
  }

  let document: string | undefined;
  let output: string | undefined;
  let crf = 18;
  let preset = "medium";
  let concurrency = 1;
  const result: Partial<ParsedArgs> = { noAudio: false, progress: false };

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    switch (arg) {
      case "--output":
        output = rest[++i];
        break;
      case "--crf":
        crf = numberArg("--crf", rest[++i]);
        break;
      case "--preset": {
        const value = rest[++i];
        if (!value) throw new Error("--preset needs a value");
        preset = value;
        break;
      }
      case "--concurrency":
        concurrency = numberArg("--concurrency", rest[++i]);
        break;
      case "--fps":
        result.fps = numberArg("--fps", rest[++i]);
        break;
      case "--width":
        result.width = numberArg("--width", rest[++i]);
        break;
      case "--height":
        result.height = numberArg("--height", rest[++i]);
        break;
      case "--range": {
        const value = rest[++i];
        if (!value) throw new Error("--range needs a value");
        result.range = parseRangeArg(value);
        break;
      }
      case "--still":
        result.still = numberArg("--still", rest[++i]);
        break;
      case "--no-audio":
        result.noAudio = true;
        break;
      case "--progress":
        result.progress = true;
        break;
      default:
        if (arg.startsWith("--")) throw new Error(`unknown option "${arg}"`);
        if (document !== undefined) throw new Error(`unexpected argument "${arg}"`);
        document = arg;
    }
  }

  if (!document) throw new Error("a document path is required (use - to read stdin)");
  if (!output) throw new Error("--output is required");
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("--concurrency must be a positive integer");
  }

  return {
    document,
    output,
    crf,
    preset,
    concurrency,
    noAudio: result.noAudio ?? false,
    progress: result.progress ?? false,
    ...(result.fps !== undefined ? { fps: result.fps } : {}),
    ...(result.width !== undefined ? { width: result.width } : {}),
    ...(result.height !== undefined ? { height: result.height } : {}),
    ...(result.range ? { range: result.range } : {}),
    ...(result.still !== undefined ? { still: result.still } : {}),
  };
}

async function readDocument(
  path: string,
): Promise<{ document: Document; baseDir: string }> {
  if (path === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    // Relative asset paths in a piped document can only mean "relative to
    // wherever the caller is standing".
    return { document: JSON.parse(text) as Document, baseDir: process.cwd() };
  }
  const absolute = resolvePath(process.cwd(), path);
  const text = readFileSync(absolute, "utf8");
  return { document: JSON.parse(text) as Document, baseDir: dirname(absolute) };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }

  const args = parseArgs(argv);
  const { document, baseDir } = await readDocument(args.document);

  const options: RenderOptions = {
    document,
    baseDir,
    output: resolvePath(process.cwd(), args.output),
    crf: args.crf,
    preset: args.preset,
    concurrency: args.concurrency,
    noAudio: args.noAudio,
    progress: args.progress,
    ...(args.fps !== undefined ? { fps: args.fps } : {}),
    ...(args.width !== undefined ? { width: args.width } : {}),
    ...(args.height !== undefined ? { height: args.height } : {}),
    ...(args.range ? { range: args.range } : {}),
    ...(args.still !== undefined ? { still: args.still } : {}),
  };

  const result = await render(options);

  for (const [id, reason] of Object.entries(result.failures)) {
    process.stderr.write(`warning: asset ${id} could not be loaded: ${reason}\n`);
  }

  const seconds = (result.elapsedMs / 1000).toFixed(1);
  process.stderr.write(
    `rendered ${result.frames} frame(s) to ${result.output} in ${seconds}s\n`,
  );
}

// Only run when executed directly, so the parser can be imported by tests.
if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    process.exit(1);
  });
}
