/**
 * Drift guard between the Rust core and this TypeScript mirror.
 *
 * The types in `index.ts` cannot be compared to the schema at runtime, so
 * instead we assert the exact field names and enum variants we believe the
 * Rust side emits. If someone renames a field in `opencut-core` and
 * regenerates the schema, these tests fail and point at the mirror that needs
 * updating — which is the whole reason the file exists.
 */

import { describe, expect, test } from "bun:test";

import schema from "../schema/document.schema.json" with { type: "json" };
import {
  effectiveDuration,
  framesForDuration,
  frameToSeconds,
  opacityAt,
  resolveDocument,
  sourceTimeAt,
  videoClipsAt,
  type Document,
} from "./index.ts";

type JsonSchema = {
  title?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  definitions?: Record<string, JsonSchema>;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  enum?: string[];
};

const defs = (schema as JsonSchema).definitions ?? {};

/**
 * Collect the string values of a unit-only enum.
 *
 * schemars emits a flat `enum` for undocumented variants but splits into
 * `oneOf` as soon as any variant carries a doc comment, so both shapes have to
 * be handled or the test breaks the moment someone documents a variant.
 */
function enumValues(def: JsonSchema | undefined): string[] {
  if (!def) return [];
  const collected = new Set<string>();
  const visit = (node: JsonSchema | undefined) => {
    if (!node) return;
    for (const v of node.enum ?? []) collected.add(v);
    for (const branch of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) visit(branch);
  };
  visit(def);
  return [...collected].sort();
}

/** Tag values of an internally tagged enum, e.g. `media` / `text` / `solid`. */
function taggedVariants(def: JsonSchema | undefined): string[] {
  return (def?.oneOf ?? [])
    .map((v) => (v.properties as Record<string, JsonSchema> | undefined)?.type?.enum?.[0])
    .filter((v): v is string => Boolean(v))
    .sort();
}

function propsOf(def: JsonSchema | undefined): string[] {
  if (!def) return [];
  // schemars wraps variants and defaulted objects in allOf/oneOf, so gather
  // properties from wherever they ended up.
  const collected = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    if (n.properties && typeof n.properties === "object") {
      for (const k of Object.keys(n.properties)) collected.add(k);
    }
    for (const key of ["allOf", "oneOf", "anyOf"]) {
      const arr = n[key];
      if (Array.isArray(arr)) arr.forEach(visit);
    }
  };
  visit(def);
  return [...collected].sort();
}

describe("schema mirror", () => {
  test("the schema root is the Document type", () => {
    expect((schema as JsonSchema).title).toBe("Document");
  });

  test("Document keeps the fields the mirror declares", () => {
    expect(Object.keys((schema as JsonSchema).properties ?? {}).sort()).toEqual([
      "assets",
      "canvas",
      "duration",
      "name",
      "tracks",
      "version",
    ]);
  });

  test("Clip keeps the fields the mirror declares", () => {
    expect(propsOf(defs.Clip)).toEqual([
      "audio_fade_in",
      "audio_fade_out",
      "duration",
      "effects",
      "fade_in",
      "fade_out",
      "fit",
      "id",
      "opacity",
      "source",
      "start",
      "transform",
      "volume",
    ]);
  });

  test("Clip requires exactly id, start, duration and source", () => {
    expect([...(defs.Clip?.required ?? [])].sort()).toEqual([
      "duration",
      "id",
      "source",
      "start",
    ]);
  });

  test("Track and Asset keep their fields", () => {
    expect(propsOf(defs.Track)).toEqual([
      "clips",
      "enabled",
      "hidden",
      "id",
      "kind",
      "muted",
      "name",
      "volume",
    ]);
    expect(propsOf(defs.Asset)).toEqual([
      "duration",
      "has_audio",
      "height",
      "id",
      "kind",
      "src",
      "width",
    ]);
  });

  test("ClipSource variants are tagged media, text and solid", () => {
    expect(taggedVariants(defs.ClipSource)).toEqual(["media", "solid", "text"]);
  });

  test("Effect variants match the mirror union", () => {
    expect(taggedVariants(defs.Effect)).toEqual([
      "blur",
      "brightness",
      "contrast",
      "grayscale",
      "saturate",
    ]);
  });

  test("Fit, TrackKind, AssetKind and TextAlign enums match", () => {
    expect(enumValues(defs.Fit)).toEqual(["contain", "cover", "fill", "none"]);
    expect(enumValues(defs.TrackKind)).toEqual(["audio", "video"]);
    expect(enumValues(defs.AssetKind)).toEqual(["audio", "image", "video"]);
    expect(enumValues(defs.TextAlign)).toEqual(["center", "left", "right"]);
  });

  test("the media variant serialises its in point as `in`", () => {
    const media = (defs.ClipSource?.oneOf ?? []).find((v) => {
      const tag = (v.properties as Record<string, JsonSchema> | undefined)?.type;
      return tag?.enum?.[0] === "media";
    });
    expect(Object.keys(media?.properties ?? {}).sort()).toEqual([
      "asset",
      "in",
      "speed",
      "type",
    ]);
  });
});

describe("defaults", () => {
  test("a bare document gains every documented default", () => {
    const doc = resolveDocument({ canvas: { width: 640, height: 480 } });
    expect(doc.canvas.fps).toEqual({ num: 30, den: 1 });
    expect(doc.canvas.background).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(doc.version).toBe(1);
    expect(doc.tracks).toEqual([]);
  });

  test("clip defaults mirror the Rust serde defaults", () => {
    const doc = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            { id: "c", start: 0, duration: 1, source: { type: "solid", color: { r: 1, g: 2, b: 3 } } },
          ],
        },
      ],
    });
    const clip = doc.tracks[0]!.clips[0]!;
    expect(clip.opacity).toBe(1);
    expect(clip.fit).toBe("contain");
    expect(clip.volume).toBe(1);
    expect(clip.effects).toEqual([]);
    expect(clip.transform).toEqual({ x: 0, y: 0, scale_x: 1, scale_y: 1, rotation: 0 });
    expect(doc.tracks[0]!.enabled).toBe(true);
  });

  test("explicit values are never overwritten by defaults", () => {
    const doc = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          enabled: false,
          clips: [
            {
              id: "c",
              start: 0,
              duration: 1,
              opacity: 0,
              transform: { x: 0.25 },
              source: { type: "solid", color: { r: 0, g: 0, b: 0, a: 0 } },
            },
          ],
        },
      ],
    });
    expect(doc.tracks[0]!.enabled).toBe(false);
    expect(doc.tracks[0]!.clips[0]!.opacity).toBe(0);
    expect(doc.tracks[0]!.clips[0]!.transform.x).toBe(0.25);
    expect(doc.tracks[0]!.clips[0]!.transform.y).toBe(0);
  });
});

describe("timing parity with the Rust core", () => {
  const ntsc = { num: 30000, den: 1001 };

  test("ntsc frame timing does not drift", () => {
    const t = frameToSeconds(ntsc, 107_891);
    expect(t).toBeLessThan(3600);
    expect(t).toBeGreaterThan(3599.9);
  });

  test("duration rounds up but tolerates float noise", () => {
    const fps = { num: 30, den: 1 };
    expect(framesForDuration(fps, 1.5)).toBe(45);
    expect(framesForDuration(fps, 0.1)).toBe(3);
    expect(framesForDuration(fps, 1 / 3)).toBe(10);
    expect(framesForDuration(fps, 0)).toBe(0);
  });
});

describe("timeline queries", () => {
  const doc: Document = {
    tracks: [
      {
        id: "v1",
        kind: "video",
        clips: [
          { id: "a", start: 0, duration: 2, source: { type: "solid", color: { r: 0, g: 0, b: 0 } } },
          { id: "b", start: 5, duration: 1.5, source: { type: "solid", color: { r: 0, g: 0, b: 0 } } },
        ],
      },
      {
        id: "v2",
        kind: "video",
        hidden: true,
        clips: [
          { id: "h", start: 0, duration: 9, source: { type: "solid", color: { r: 0, g: 0, b: 0 } } },
        ],
      },
    ],
  };

  test("duration falls back to the timeline extent", () => {
    expect(effectiveDuration(resolveDocument(doc))).toBe(9);
  });

  test("hidden tracks are excluded from compositing but still count for length", () => {
    const resolved = resolveDocument(doc);
    expect(videoClipsAt(resolved, 3).map((c) => c.id)).toEqual([]);
    expect(videoClipsAt(resolved, 1).map((c) => c.id)).toEqual(["a"]);
  });

  test("clip ranges are half open", () => {
    const resolved = resolveDocument(doc);
    expect(videoClipsAt(resolved, 2).map((c) => c.id)).toEqual([]);
    expect(videoClipsAt(resolved, 1.999).map((c) => c.id)).toEqual(["a"]);
  });

  test("fades shape opacity identically to the Rust core", () => {
    const resolved = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            {
              id: "a",
              start: 1,
              duration: 4,
              fade_in: 1,
              fade_out: 2,
              source: { type: "solid", color: { r: 0, g: 0, b: 0 } },
            },
          ],
        },
      ],
    });
    const clip = resolved.tracks[0]!.clips[0]!;
    expect(opacityAt(clip, 0.5)).toBe(0);
    expect(opacityAt(clip, 1)).toBe(0);
    expect(opacityAt(clip, 1.5)).toBeCloseTo(0.5, 9);
    expect(opacityAt(clip, 2.5)).toBe(1);
    expect(opacityAt(clip, 4)).toBeCloseTo(0.5, 9);
    expect(opacityAt(clip, 5)).toBe(0);
  });

  test("speed maps timeline time into the source", () => {
    const resolved = resolveDocument({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            {
              id: "a",
              start: 10,
              duration: 5,
              source: { type: "media", asset: "x", in: 2, speed: 2 },
            },
          ],
        },
      ],
    });
    const clip = resolved.tracks[0]!.clips[0]!;
    expect(sourceTimeAt(clip, 10)).toBe(2);
    expect(sourceTimeAt(clip, 12)).toBe(6);
  });
});
