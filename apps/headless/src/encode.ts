/**
 * ffmpeg invocation.
 *
 * Frames arrive from the browser as raw RGBA and are piped straight into
 * ffmpeg's stdin. Nothing is written to disk in between, so a long render
 * costs no temporary space and no extra encode pass.
 */

import { spawn } from "node:child_process";
import { extname } from "node:path";

import type { AudioGraph } from "./audio.ts";

export interface EncodeSettings {
  width: number;
  height: number;
  /** Frame rate as a rational, matching the document. */
  fps: { num: number; den: number };
  output: string;
  crf: number;
  preset: string;
}

/** Which encoders a container needs. */
export interface CodecChoice {
  video: string;
  audio: string | null;
  /** Extra output arguments, e.g. faststart for MP4. */
  extra: string[];
}

/**
 * Pick codecs from the output extension.
 *
 * Guessing from the extension is what users expect: `out.webm` should not
 * silently produce an MP4 stream in a WebM container.
 */
export function codecsFor(output: string): CodecChoice {
  switch (extname(output).toLowerCase()) {
    case ".webm":
      return { video: "libvpx-vp9", audio: "libopus", extra: ["-row-mt", "1"] };
    case ".mkv":
      return { video: "libx264", audio: "aac", extra: [] };
    case ".mov":
      return { video: "libx264", audio: "aac", extra: ["-movflags", "+faststart"] };
    case ".gif":
      return { video: "gif", audio: null, extra: [] };
    case ".mp4":
    default:
      return { video: "libx264", audio: "aac", extra: ["-movflags", "+faststart"] };
  }
}

/** True when the output is a single image rather than a movie. */
export function isStillOutput(output: string): boolean {
  return [".png", ".jpg", ".jpeg", ".webp"].includes(extname(output).toLowerCase());
}

/**
 * Assemble the ffmpeg argument list.
 *
 * Kept pure and separate from the spawn so the exact command can be asserted
 * in tests and printed for debugging.
 */
export function buildFfmpegArgs(settings: EncodeSettings, audio: AudioGraph | null): string[] {
  const { width, height, fps, output, crf, preset } = settings;
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];

  // The raw frame stream is always input 0, which is what the audio graph's
  // input indices are numbered against.
  args.push(
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${width}x${height}`,
    "-r",
    `${fps.num}/${fps.den}`,
    "-i",
    "pipe:0",
  );

  if (isStillOutput(output)) {
    return [...args, "-frames:v", "1", output];
  }

  const hasAudio = Boolean(audio?.outputLabel);
  if (audio && hasAudio) args.push(...audio.inputArgs);

  const codecs = codecsFor(output);
  if (hasAudio && audio) {
    args.push("-filter_complex", audio.filterComplex);
    args.push("-map", "0:v", "-map", `[${audio.outputLabel}]`);
  } else {
    args.push("-map", "0:v");
  }

  args.push("-c:v", codecs.video);
  if (codecs.video !== "gif") {
    args.push("-crf", String(crf), "-preset", preset, "-pix_fmt", "yuv420p");
  }
  args.push(...codecs.extra);

  if (hasAudio && codecs.audio) {
    args.push("-c:a", codecs.audio, "-b:a", "192k");
  }

  // The video stream defines the length; audio is already trimmed to match,
  // and -shortest guards against a rounding difference leaving a dangling tail.
  args.push("-r", `${fps.num}/${fps.den}`, "-shortest", output);
  return args;
}

export interface Encoder {
  /** Write one raw RGBA frame, respecting backpressure. */
  writeFrame(frame: Uint8Array): Promise<void>;
  /** Close stdin and wait for ffmpeg to finish. */
  finish(): Promise<void>;
  /** Kill ffmpeg, e.g. after a render error. */
  abort(): void;
}

/**
 * Start ffmpeg and return a handle for streaming frames into it.
 *
 * stderr is buffered rather than inherited so a failure can be reported with
 * the actual ffmpeg message instead of a bare exit code.
 */
export function startEncoder(
  settings: EncodeSettings,
  audio: AudioGraph | null,
  ffmpegPath = "ffmpeg",
): Encoder {
  const args = buildFfmpegArgs(settings, audio);
  const child = spawn(ffmpegPath, args, { stdio: ["pipe", "ignore", "pipe"] });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    // A pathological failure loop could otherwise grow without bound.
    if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
  });

  let spawnError: Error | null = null;
  child.on("error", (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });

  const exited = new Promise<number>((resolve, reject) => {
    child.on("close", (code) => resolve(code ?? -1));
    child.on("error", reject);
  });

  return {
    async writeFrame(frame: Uint8Array): Promise<void> {
      if (spawnError) throw spawnError;
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed) {
        throw new Error(`ffmpeg exited early${stderr ? `: ${stderr.trim()}` : ""}`);
      }
      // Honouring the drain signal is what keeps memory flat: a 4K frame is
      // 33 MB, and ignoring backpressure buffers the entire render in RAM.
      if (!stdin.write(frame)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            stdin.off("error", onError);
            resolve();
          };
          const onError = (error: Error) => {
            stdin.off("drain", onDrain);
            reject(error);
          };
          stdin.once("drain", onDrain);
          stdin.once("error", onError);
        });
      }
    },

    async finish(): Promise<void> {
      if (spawnError) throw spawnError;
      child.stdin?.end();
      const code = await exited;
      if (code !== 0) {
        throw new Error(
          `ffmpeg exited with code ${code}${stderr ? `:\n${stderr.trim()}` : ""}`,
        );
      }
    },

    abort(): void {
      child.kill("SIGKILL");
    },
  };
}

/** Verify ffmpeg is usable before starting a render. */
export async function checkFfmpeg(ffmpegPath = "ffmpeg"): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath, ["-version"], { stdio: "ignore" });
    child.on("error", () =>
      reject(
        new Error(
          `could not run \`${ffmpegPath}\`. Install ffmpeg, or set OPENCUT_FFMPEG to its path.`,
        ),
      ),
    );
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`\`${ffmpegPath} -version\` failed`)),
    );
  });
}
