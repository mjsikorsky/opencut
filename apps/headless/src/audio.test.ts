import { describe, expect, test } from "bun:test";

import { resolveDocument, type Document } from "@opencut/schema";

import { atempoChain, buildAudioGraph, collectSegments, escapeFilterValue } from "./audio.ts";

const resolveSrc = (id: string) => `/media/${id}.mp4`;

function doc(overrides: Document): ReturnType<typeof resolveDocument> {
  return resolveDocument({
    canvas: { width: 640, height: 360 },
    ...overrides,
  });
}

const fullWindow = { start: 0, end: 10 };

describe("collectSegments", () => {
  test("a video clip carries its own audio", () => {
    const d = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4", has_audio: true }],
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "c", start: 1, duration: 2, source: { type: "media", asset: "v" } }],
        },
      ],
    });
    const segments = collectSegments(d, fullWindow, resolveSrc);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.outputStart).toBe(1);
    expect(segments[0]!.outputDuration).toBe(2);
  });

  test("muted and disabled tracks contribute nothing", () => {
    const base = (extra: Record<string, unknown>) =>
      doc({
        assets: [{ id: "v", kind: "video", src: "v.mp4" }],
        tracks: [
          {
            id: "a1",
            kind: "audio",
            ...extra,
            clips: [{ id: "c", start: 0, duration: 2, source: { type: "media", asset: "v" } }],
          },
        ],
      });
    expect(collectSegments(base({ muted: true }), fullWindow, resolveSrc)).toHaveLength(0);
    expect(collectSegments(base({ enabled: false }), fullWindow, resolveSrc)).toHaveLength(0);
    expect(collectSegments(base({ volume: 0 }), fullWindow, resolveSrc)).toHaveLength(0);
    expect(collectSegments(base({}), fullWindow, resolveSrc)).toHaveLength(1);
  });

  test("assets known to have no audio are skipped", () => {
    const d = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4", has_audio: false }],
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "c", start: 0, duration: 2, source: { type: "media", asset: "v" } }],
        },
      ],
    });
    expect(collectSegments(d, fullWindow, resolveSrc)).toHaveLength(0);
  });

  test("images never contribute audio", () => {
    const d = doc({
      assets: [{ id: "i", kind: "image", src: "i.png" }],
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "c", start: 0, duration: 2, source: { type: "media", asset: "i" } }],
        },
      ],
    });
    expect(collectSegments(d, fullWindow, resolveSrc)).toHaveLength(0);
  });

  test("track and clip volume multiply", () => {
    const d = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4" }],
      tracks: [
        {
          id: "a1",
          kind: "audio",
          volume: 0.5,
          clips: [
            { id: "c", start: 0, duration: 2, volume: 0.5, source: { type: "media", asset: "v" } },
          ],
        },
      ],
    });
    expect(collectSegments(d, fullWindow, resolveSrc)[0]!.volume).toBe(0.25);
  });

  test("speed scales how much source is consumed", () => {
    const d = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4" }],
      tracks: [
        {
          id: "a1",
          kind: "audio",
          clips: [
            {
              id: "c",
              start: 0,
              duration: 2,
              source: { type: "media", asset: "v", in: 5, speed: 2 },
            },
          ],
        },
      ],
    });
    const seg = collectSegments(d, fullWindow, resolveSrc)[0]!;
    expect(seg.sourceIn).toBe(5);
    expect(seg.sourceDuration).toBe(4);
    expect(seg.outputDuration).toBe(2);
  });
});

describe("render windows", () => {
  const d = doc({
    assets: [{ id: "v", kind: "video", src: "v.mp4" }],
    tracks: [
      {
        id: "a1",
        kind: "audio",
        clips: [
          { id: "c", start: 2, duration: 6, source: { type: "media", asset: "v", in: 10 } },
        ],
      },
    ],
  });

  test("a clip entirely outside the window is dropped", () => {
    expect(collectSegments(d, { start: 9, end: 10 }, resolveSrc)).toHaveLength(0);
  });

  test("a clip straddling the window start is trimmed into the source", () => {
    const seg = collectSegments(d, { start: 4, end: 8 }, resolveSrc)[0]!;
    // The window skips the first 2s of the clip, so the source in point moves
    // forward by the same amount.
    expect(seg.sourceIn).toBe(12);
    expect(seg.outputStart).toBe(0);
    expect(seg.outputDuration).toBe(4);
  });

  test("a clip straddling the window end is truncated", () => {
    const seg = collectSegments(d, { start: 0, end: 5 }, resolveSrc)[0]!;
    expect(seg.outputStart).toBe(2);
    expect(seg.outputDuration).toBe(3);
  });

  test("a fade cut by the window start is shortened, not restarted", () => {
    const faded = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4" }],
      tracks: [
        {
          id: "a1",
          kind: "audio",
          clips: [
            {
              id: "c",
              start: 0,
              duration: 8,
              audio_fade_in: 4,
              source: { type: "media", asset: "v" },
            },
          ],
        },
      ],
    });
    const seg = collectSegments(faded, { start: 3, end: 8 }, resolveSrc)[0]!;
    expect(seg.fadeIn).toBe(1);
  });
});

describe("atempoChain", () => {
  test("unit speed needs no filter", () => {
    expect(atempoChain(1)).toEqual([]);
  });

  test("an in-range speed is a single filter", () => {
    expect(atempoChain(2)).toEqual(["atempo=2"]);
    expect(atempoChain(0.5)).toEqual(["atempo=0.5"]);
  });

  test("speeds below the atempo floor are decomposed", () => {
    // atempo rejects anything under 0.5, so 0.25 has to become 0.5 * 0.5.
    const chain = atempoChain(0.25);
    expect(chain).toEqual(["atempo=0.5", "atempo=0.5"]);
    const product = chain.reduce((acc, f) => acc * Number(f.split("=")[1]), 1);
    expect(product).toBeCloseTo(0.25, 9);
  });

  test("speeds above the atempo ceiling are decomposed", () => {
    const chain = atempoChain(400);
    const product = chain.reduce((acc, f) => acc * Number(f.split("=")[1]), 1);
    expect(product).toBeCloseTo(400, 6);
    expect(chain.every((f) => Number(f.split("=")[1]) <= 100)).toBe(true);
  });

  test("a nonsensical speed produces no filter rather than a broken graph", () => {
    expect(atempoChain(0)).toEqual([]);
    expect(atempoChain(Number.NaN)).toEqual([]);
  });
});

describe("buildAudioGraph", () => {
  const withAudio = doc({
    assets: [{ id: "v", kind: "video", src: "v.mp4" }],
    tracks: [
      {
        id: "a1",
        kind: "audio",
        clips: [
          {
            id: "c",
            start: 1,
            duration: 2,
            volume: 0.5,
            audio_fade_in: 0.5,
            audio_fade_out: 0.5,
            source: { type: "media", asset: "v" },
          },
        ],
      },
    ],
  });

  test("a document with no audio yields no output label", () => {
    const silent = doc({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            { id: "c", start: 0, duration: 1, source: { type: "solid", color: { r: 0, g: 0, b: 0 } } },
          ],
        },
      ],
    });
    const graph = buildAudioGraph(silent, fullWindow, resolveSrc);
    expect(graph.outputLabel).toBeNull();
    expect(graph.inputArgs).toEqual([]);
  });

  test("seeking happens before -i so ffmpeg does not decode from zero", () => {
    const graph = buildAudioGraph(withAudio, fullWindow, resolveSrc);
    const ssIndex = graph.inputArgs.indexOf("-ss");
    const iIndex = graph.inputArgs.indexOf("-i");
    expect(ssIndex).toBeGreaterThanOrEqual(0);
    expect(ssIndex).toBeLessThan(iIndex);
  });

  test("a silent base of the full length is always mixed in", () => {
    // Without this, a timeline ending in silence produces audio shorter than
    // its video and players report a broken duration.
    const graph = buildAudioGraph(withAudio, fullWindow, resolveSrc);
    expect(graph.filterComplex).toContain("anullsrc=r=48000:cl=stereo");
    expect(graph.filterComplex).toContain("atrim=duration=10.000000[abase]");
  });

  test("the mix does not normalise away the authored levels", () => {
    const graph = buildAudioGraph(withAudio, fullWindow, resolveSrc);
    expect(graph.filterComplex).toContain("normalize=0");
    expect(graph.filterComplex).toContain("volume=0.5");
  });

  test("delay is applied to every channel", () => {
    const graph = buildAudioGraph(withAudio, fullWindow, resolveSrc);
    expect(graph.filterComplex).toContain("adelay=1000:all=1");
  });

  test("a clip starting at zero gets no delay filter", () => {
    const atZero = doc({
      assets: [{ id: "v", kind: "video", src: "v.mp4" }],
      tracks: [
        {
          id: "a1",
          kind: "audio",
          clips: [{ id: "c", start: 0, duration: 2, source: { type: "media", asset: "v" } }],
        },
      ],
    });
    expect(buildAudioGraph(atZero, fullWindow, resolveSrc).filterComplex).not.toContain("adelay");
  });

  test("fade out is positioned relative to the end of the segment", () => {
    const graph = buildAudioGraph(withAudio, fullWindow, resolveSrc);
    expect(graph.filterComplex).toContain("afade=t=out:st=1.500000:d=0.500000");
  });

  test("every input is mixed exactly once", () => {
    const two = doc({
      assets: [
        { id: "a", kind: "audio", src: "a.mp3" },
        { id: "b", kind: "audio", src: "b.mp3" },
      ],
      tracks: [
        {
          id: "a1",
          kind: "audio",
          clips: [{ id: "c1", start: 0, duration: 2, source: { type: "media", asset: "a" } }],
        },
        {
          id: "a2",
          kind: "audio",
          clips: [{ id: "c2", start: 0, duration: 2, source: { type: "media", asset: "b" } }],
        },
      ],
    });
    const graph = buildAudioGraph(two, fullWindow, resolveSrc);
    expect(graph.filterComplex).toContain("amix=inputs=3");
    expect(graph.inputArgs.filter((a) => a === "-i")).toHaveLength(2);
  });
});

describe("escapeFilterValue", () => {
  test("colons and quotes are escaped so paths cannot break the graph", () => {
    expect(escapeFilterValue("C:/tmp/a'b.mp4")).toBe("C\\:/tmp/a\\'b.mp4");
  });
});
