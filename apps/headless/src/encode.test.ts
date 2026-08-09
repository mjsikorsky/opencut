import { describe, expect, test } from "bun:test";

import type { AudioGraph } from "./audio.ts";
import { buildFfmpegArgs, codecsFor, isStillOutput } from "./encode.ts";

const settings = {
  width: 1920,
  height: 1080,
  fps: { num: 30, den: 1 },
  output: "out.mp4",
  crf: 18,
  preset: "medium",
};

const graph: AudioGraph = {
  inputArgs: ["-ss", "0.000000", "-i", "/tmp/clip.mp4"],
  filterComplex: "[1:a]aresample=48000[a0];[a0]amix=inputs=1[aout]",
  outputLabel: "aout",
};

/** Value that follows a flag, so assertions read as pairs rather than indices. */
function valueAfter(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

describe("codecsFor", () => {
  test("the extension picks the codecs, so out.webm is really WebM", () => {
    expect(codecsFor("out.webm").video).toBe("libvpx-vp9");
    expect(codecsFor("out.webm").audio).toBe("libopus");
    expect(codecsFor("out.mp4").video).toBe("libx264");
    expect(codecsFor("out.mov").video).toBe("libx264");
    expect(codecsFor("out.mkv").video).toBe("libx264");
  });

  test("an unknown extension falls back to MP4 rather than failing", () => {
    expect(codecsFor("out.weird").video).toBe("libx264");
  });

  test("the extension check is case insensitive", () => {
    expect(codecsFor("OUT.WEBM").video).toBe("libvpx-vp9");
  });

  test("MP4 and MOV get faststart so the file plays before it finishes downloading", () => {
    expect(codecsFor("out.mp4").extra).toContain("+faststart");
    expect(codecsFor("out.mov").extra).toContain("+faststart");
    expect(codecsFor("out.mkv").extra).toEqual([]);
  });

  test("GIF has no audio track to encode", () => {
    expect(codecsFor("out.gif").audio).toBeNull();
  });
});

describe("isStillOutput", () => {
  test("image extensions render one frame", () => {
    expect(isStillOutput("frame.png")).toBe(true);
    expect(isStillOutput("frame.JPG")).toBe(true);
    expect(isStillOutput("frame.webp")).toBe(true);
  });

  test("video extensions do not", () => {
    expect(isStillOutput("out.mp4")).toBe(false);
    expect(isStillOutput("out.gif")).toBe(false);
  });
});

describe("buildFfmpegArgs", () => {
  test("the raw frame stream is always input 0", () => {
    const args = buildFfmpegArgs(settings, null);
    const firstInput = args.indexOf("-i");
    expect(args[firstInput + 1]).toBe("pipe:0");
    expect(valueAfter(args, "-f")).toBe("rawvideo");
    expect(valueAfter(args, "-pix_fmt")).toBe("rgba");
  });

  test("the frame size and rate come from the resolved settings", () => {
    const args = buildFfmpegArgs(settings, null);
    expect(valueAfter(args, "-s")).toBe("1920x1080");
    expect(valueAfter(args, "-r")).toBe("30/1");
  });

  test("a fractional frame rate stays rational instead of being rounded", () => {
    const args = buildFfmpegArgs(
      { ...settings, fps: { num: 30000, den: 1001 } },
      null,
    );
    expect(valueAfter(args, "-r")).toBe("30000/1001");
  });

  test("without audio only the video stream is mapped", () => {
    const args = buildFfmpegArgs(settings, null);
    expect(args).toContain("-map");
    expect(args).toContain("0:v");
    expect(args).not.toContain("-filter_complex");
    expect(args).not.toContain("-c:a");
  });

  test("an audio graph contributes its inputs, filter and mapping", () => {
    const args = buildFfmpegArgs(settings, graph);
    expect(valueAfter(args, "-filter_complex")).toBe(graph.filterComplex);
    expect(args).toContain("[aout]");
    expect(valueAfter(args, "-c:a")).toBe("aac");
    // The audio input must come after the frame pipe so its index is 1.
    expect(args.indexOf("/tmp/clip.mp4")).toBeGreaterThan(args.indexOf("pipe:0"));
  });

  test("a graph with no audible segments is treated as no audio at all", () => {
    const silent: AudioGraph = { inputArgs: [], filterComplex: "", outputLabel: null };
    const args = buildFfmpegArgs(settings, silent);
    expect(args).not.toContain("-filter_complex");
    expect(args).not.toContain("-c:a");
  });

  test("output is yuv420p so the file plays outside of ffmpeg", () => {
    const args = buildFfmpegArgs(settings, null);
    expect(args.filter((a) => a === "-pix_fmt").length).toBe(2);
    expect(args[args.lastIndexOf("-pix_fmt") + 1]).toBe("yuv420p");
  });

  test("quality settings are forwarded verbatim", () => {
    const args = buildFfmpegArgs({ ...settings, crf: 23, preset: "veryfast" }, null);
    expect(valueAfter(args, "-crf")).toBe("23");
    expect(valueAfter(args, "-preset")).toBe("veryfast");
  });

  test("a still output takes a single frame and skips codec settings", () => {
    const args = buildFfmpegArgs({ ...settings, output: "frame.png" }, graph);
    expect(valueAfter(args, "-frames:v")).toBe("1");
    expect(args.at(-1)).toBe("frame.png");
    expect(args).not.toContain("-c:v");
  });

  test("WebM output uses the VP9 pair", () => {
    const args = buildFfmpegArgs({ ...settings, output: "out.webm" }, graph);
    expect(valueAfter(args, "-c:v")).toBe("libvpx-vp9");
    expect(valueAfter(args, "-c:a")).toBe("libopus");
  });

  test("GIF skips crf and audio, which it cannot carry", () => {
    const args = buildFfmpegArgs({ ...settings, output: "out.gif" }, graph);
    expect(args).not.toContain("-crf");
    expect(args).not.toContain("-c:a");
  });

  test("the output path is the final argument", () => {
    expect(buildFfmpegArgs(settings, graph).at(-1)).toBe("out.mp4");
  });

  test("existing files are overwritten rather than prompting on stdin", () => {
    expect(buildFfmpegArgs(settings, null)).toContain("-y");
  });
});
