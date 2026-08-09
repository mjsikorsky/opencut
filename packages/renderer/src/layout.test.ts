import { describe, expect, test } from "bun:test";

import { resolveDocument } from "@opencut/schema";

import {
  effectsToFilter,
  fitRect,
  requiredAssetIds,
  textAnchor,
  textBaselines,
  textFont,
  textScale,
  translationPixels,
  wrapText,
} from "./layout.ts";

const canvas = { width: 1920, height: 1080 };

describe("fitRect", () => {
  test("contain letterboxes a wider source", () => {
    const r = fitRect({ width: 2000, height: 500 }, canvas, "contain");
    expect(r.width).toBe(1920);
    expect(r.height).toBe(480);
    expect(r.x).toBe(0);
    expect(r.y).toBe(300);
  });

  test("cover crops instead of letterboxing", () => {
    const r = fitRect({ width: 2000, height: 500 }, canvas, "cover");
    expect(r.height).toBe(1080);
    expect(r.width).toBe(4320);
    // Overflow is split evenly, so the crop is centred.
    expect(r.x).toBe((1920 - 4320) / 2);
    expect(r.y).toBe(0);
  });

  test("fill ignores aspect ratio", () => {
    const r = fitRect({ width: 100, height: 100 }, canvas, "fill");
    expect(r).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  test("none keeps the source size, centred", () => {
    const r = fitRect({ width: 640, height: 360 }, canvas, "none");
    expect(r.width).toBe(640);
    expect(r.x).toBe(640);
    expect(r.y).toBe(360);
  });

  test("a matching aspect ratio is identical under contain and cover", () => {
    const source = { width: 1280, height: 720 };
    expect(fitRect(source, canvas, "contain")).toEqual(fitRect(source, canvas, "cover"));
  });

  test("a zero sized source falls back to filling rather than producing NaN", () => {
    // A <video> reports 0x0 until metadata loads; that must not blank a frame.
    const r = fitRect({ width: 0, height: 0 }, canvas, "contain");
    expect(r).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(Number.isNaN(r.width)).toBe(false);
  });

  test("a taller-than-canvas source is contained by height", () => {
    const r = fitRect({ width: 1080, height: 1920 }, canvas, "contain");
    expect(r.height).toBe(1080);
    expect(r.width).toBe(607.5);
  });
});

describe("transforms are resolution independent", () => {
  test("normalised offsets scale with the canvas", () => {
    const doc = resolveDocument({
      tracks: [
        {
          id: "v",
          kind: "video",
          clips: [
            {
              id: "c",
              start: 0,
              duration: 1,
              transform: { x: 0.25, y: -0.5 },
              source: { type: "solid", color: { r: 0, g: 0, b: 0 } },
            },
          ],
        },
      ],
    });
    const clip = doc.tracks[0]!.clips[0]!;
    expect(translationPixels(clip, canvas)).toEqual({ dx: 480, dy: -540 });
    expect(translationPixels(clip, { width: 3840, height: 2160 })).toEqual({
      dx: 960,
      dy: -1080,
    });
  });

  test("text scales relative to a 1080-tall reference canvas", () => {
    expect(textScale({ width: 1920, height: 1080 })).toBe(1);
    expect(textScale({ width: 3840, height: 2160 })).toBe(2);
    expect(textFont({ font_size: 64, font_weight: 700 }, { width: 3840, height: 2160 })).toBe(
      "700 128px Inter, sans-serif",
    );
  });
});

describe("effectsToFilter", () => {
  test("no effects disables filtering explicitly", () => {
    // An empty string is ambiguous across engines, so "none" is used instead.
    expect(effectsToFilter([])).toBe("none");
  });

  test("effects are emitted in document order", () => {
    expect(
      effectsToFilter([
        { type: "blur", radius: 4 },
        { type: "brightness", amount: 1.2 },
        { type: "grayscale", amount: 0.5 },
      ]),
    ).toBe("blur(4px) brightness(1.2) grayscale(0.5)");
  });

  test("out of range amounts are clamped rather than passed through", () => {
    expect(effectsToFilter([{ type: "blur", radius: -10 }])).toBe("blur(0px)");
    expect(effectsToFilter([{ type: "grayscale", amount: 4 }])).toBe("grayscale(1)");
    expect(effectsToFilter([{ type: "brightness", amount: -1 }])).toBe("brightness(0)");
  });
});

describe("wrapText", () => {
  // 10px per character keeps the expectations easy to reason about.
  const measure = (s: string) => s.length * 10;

  test("wraps on word boundaries", () => {
    expect(wrapText("aaa bbb ccc ddd", 70, measure)).toEqual(["aaa bbb", "ccc ddd"]);
  });

  test("honours explicit newlines", () => {
    expect(wrapText("one\ntwo", 1000, measure)).toEqual(["one", "two"]);
  });

  test("preserves blank lines between paragraphs", () => {
    expect(wrapText("a\n\nb", 1000, measure)).toEqual(["a", "", "b"]);
  });

  test("a single overlong word is kept rather than dropped", () => {
    expect(wrapText("supercalifragilistic", 50, measure)).toEqual(["supercalifragilistic"]);
  });

  test("an overlong word does not swallow the following words", () => {
    expect(wrapText("supercalifragilistic ok", 50, measure)).toEqual([
      "supercalifragilistic",
      "ok",
    ]);
  });

  test("empty text still yields one line so layout stays stable", () => {
    expect(wrapText("", 100, measure)).toEqual([""]);
  });

  test("runs of whitespace collapse", () => {
    expect(wrapText("a    b", 1000, measure)).toEqual(["a b"]);
  });
});

describe("text block placement", () => {
  test("a single line is centred on the anchor", () => {
    expect(textBaselines(1, 100, 540)).toEqual([540]);
  });

  test("multiple lines are centred as a block", () => {
    expect(textBaselines(2, 100, 540)).toEqual([490, 590]);
    expect(textBaselines(3, 100, 540)).toEqual([440, 540, 640]);
  });

  test("alignment picks both the canvas alignment and the x anchor", () => {
    expect(textAnchor("center", canvas)).toEqual({ textAlign: "center", x: 960 });
    expect(textAnchor("left", canvas)).toEqual({ textAlign: "left", x: 153.6 });
    expect(textAnchor("right", canvas)).toEqual({ textAlign: "right", x: 1766.4 });
  });
});

describe("requiredAssetIds", () => {
  test("collects media assets from visible video tracks only", () => {
    const doc = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            { id: "a", start: 0, duration: 1, source: { type: "media", asset: "used" } },
            { id: "b", start: 1, duration: 1, source: { type: "solid", color: { r: 0, g: 0, b: 0 } } },
          ],
        },
        {
          id: "v2",
          kind: "video",
          hidden: true,
          clips: [{ id: "c", start: 0, duration: 1, source: { type: "media", asset: "hidden" } }],
        },
        {
          id: "a1",
          kind: "audio",
          clips: [{ id: "d", start: 0, duration: 1, source: { type: "media", asset: "sound" } }],
        },
      ],
    });
    // Audio assets are handled by ffmpeg, not the browser, so they are not
    // preloaded into the page.
    expect(requiredAssetIds(doc)).toEqual(["used"]);
  });

  test("an asset used twice is only listed once", () => {
    const doc = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            { id: "a", start: 0, duration: 1, source: { type: "media", asset: "x" } },
            { id: "b", start: 1, duration: 1, source: { type: "media", asset: "x" } },
          ],
        },
      ],
    });
    expect(requiredAssetIds(doc)).toEqual(["x"]);
  });
});
