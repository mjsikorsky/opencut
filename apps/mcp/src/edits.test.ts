import { describe, expect, test } from "bun:test";

import type { Clip, Document } from "@opencut/schema";

import { applyEdits, clipIds, EditError, type Edit } from "./edits.ts";

const solid = (id: string, start: number, duration: number): Clip => ({
  id,
  start,
  duration,
  source: { type: "solid", color: { r: 0, g: 0, b: 0, a: 1 } },
});

function baseDoc(): Document {
  return {
    version: 1,
    canvas: { width: 1920, height: 1080 },
    assets: [{ id: "a1", kind: "video", src: "clip.mp4" }],
    tracks: [{ id: "t1", kind: "video", clips: [solid("c1", 0, 1)] }],
  };
}

describe("applyEdits", () => {
  test("the input document is never mutated", () => {
    const doc = baseDoc();
    const snapshot = JSON.stringify(doc);
    applyEdits(doc, [{ op: "set_name", name: "changed" }]);
    expect(JSON.stringify(doc)).toBe(snapshot);
  });

  test("a batch is atomic: one bad edit leaves nothing applied", () => {
    const doc = baseDoc();
    const edits: Edit[] = [
      { op: "set_name", name: "first" },
      { op: "remove_clip", id: "does-not-exist" },
    ];
    expect(() => applyEdits(doc, edits)).toThrow(EditError);
    expect(doc.name).toBeUndefined();
  });

  test("the failing edit is identified by position and operation", () => {
    expect(() =>
      applyEdits(baseDoc(), [
        { op: "set_name", name: "x" },
        { op: "remove_track", id: "nope" },
      ]),
    ).toThrow(/edit 2 \(remove_track\)/);
  });

  test("a missing collection is filled in rather than crashing", () => {
    const bare: Document = { canvas: { width: 640, height: 360 } };
    const next = applyEdits(bare, [
      { op: "add_track", track: { id: "t1", kind: "video" } },
      { op: "add_clip", track: "t1", clip: solid("c1", 0, 2) },
    ]);
    expect(next.tracks?.[0]?.clips).toHaveLength(1);
  });
});

describe("canvas and name", () => {
  test("set_canvas merges rather than replacing", () => {
    const next = applyEdits(baseDoc(), [{ op: "set_canvas", canvas: { width: 1280 } }]);
    expect(next.canvas).toEqual({ width: 1280, height: 1080 });
  });

  test("set_name replaces the project name", () => {
    expect(applyEdits(baseDoc(), [{ op: "set_name", name: "Reel" }]).name).toBe("Reel");
  });
});

describe("assets", () => {
  test("an asset can be added", () => {
    const next = applyEdits(baseDoc(), [
      { op: "add_asset", asset: { id: "a2", kind: "image", src: "logo.png" } },
    ]);
    expect(next.assets).toHaveLength(2);
  });

  test("a duplicate asset id is refused", () => {
    expect(() =>
      applyEdits(baseDoc(), [
        { op: "add_asset", asset: { id: "a1", kind: "image", src: "other.png" } },
      ]),
    ).toThrow(/already exists/);
  });

  test("removing an asset leaves referencing clips for the validator to report", () => {
    const doc = baseDoc();
    doc.tracks![0]!.clips = [
      { id: "c1", start: 0, duration: 1, source: { type: "media", asset: "a1" } },
    ];
    const next = applyEdits(doc, [{ op: "remove_asset", id: "a1" }]);
    expect(next.assets).toHaveLength(0);
    // Deleting the clip too would silently throw away the author's work.
    expect(next.tracks?.[0]?.clips).toHaveLength(1);
  });

  test("removing an unknown asset is an error, not a no-op", () => {
    expect(() => applyEdits(baseDoc(), [{ op: "remove_asset", id: "zz" }])).toThrow(/no asset/);
  });
});

describe("tracks", () => {
  test("a track can be added with no clips", () => {
    const next = applyEdits(baseDoc(), [{ op: "add_track", track: { id: "t2", kind: "audio" } }]);
    expect(next.tracks?.[1]).toEqual({ id: "t2", kind: "audio", clips: [] });
  });

  test("a duplicate track id is refused", () => {
    expect(() =>
      applyEdits(baseDoc(), [{ op: "add_track", track: { id: "t1", kind: "audio" } }]),
    ).toThrow(/already exists/);
  });

  test("update_track patches only the given fields", () => {
    const next = applyEdits(baseDoc(), [
      { op: "update_track", id: "t1", patch: { muted: true } },
    ]);
    expect(next.tracks?.[0]?.muted).toBe(true);
    expect(next.tracks?.[0]?.kind).toBe("video");
  });

  test("an unknown track id lists the ids that do exist", () => {
    expect(() => applyEdits(baseDoc(), [{ op: "update_track", id: "t9", patch: {} }])).toThrow(
      /tracks: t1/,
    );
  });
});

describe("clips", () => {
  test("clips are kept sorted by start time", () => {
    const next = applyEdits(baseDoc(), [
      { op: "add_clip", track: "t1", clip: solid("c3", 5, 1) },
      { op: "add_clip", track: "t1", clip: solid("c2", 2, 1) },
    ]);
    expect(next.tracks?.[0]?.clips?.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });

  test("a duplicate clip id anywhere in the document is refused", () => {
    expect(() =>
      applyEdits(baseDoc(), [
        { op: "add_track", track: { id: "t2", kind: "video" } },
        { op: "add_clip", track: "t2", clip: solid("c1", 0, 1) },
      ]),
    ).toThrow(/already exists/);
  });

  test("update_clip merges the transform instead of replacing it", () => {
    const doc = baseDoc();
    doc.tracks![0]!.clips![0]!.transform = { x: 0.5, scale_x: 2 };
    const next = applyEdits(doc, [
      { op: "update_clip", id: "c1", patch: { transform: { y: 0.25 } } },
    ]);
    // Losing scale_x here would silently undo earlier work.
    expect(next.tracks?.[0]?.clips?.[0]?.transform).toEqual({ x: 0.5, scale_x: 2, y: 0.25 });
  });

  test("update_clip can change duration and opacity", () => {
    const next = applyEdits(baseDoc(), [
      { op: "update_clip", id: "c1", patch: { duration: 4, opacity: 0.5 } },
    ]);
    expect(next.tracks?.[0]?.clips?.[0]).toMatchObject({ duration: 4, opacity: 0.5 });
  });

  test("a clip can be removed", () => {
    const next = applyEdits(baseDoc(), [{ op: "remove_clip", id: "c1" }]);
    expect(next.tracks?.[0]?.clips).toHaveLength(0);
  });

  test("move_clip retimes a clip in place", () => {
    const next = applyEdits(baseDoc(), [{ op: "move_clip", id: "c1", start: 3 }]);
    expect(next.tracks?.[0]?.clips?.[0]?.start).toBe(3);
  });

  test("move_clip can send a clip to another track", () => {
    const next = applyEdits(baseDoc(), [
      { op: "add_track", track: { id: "t2", kind: "video" } },
      { op: "move_clip", id: "c1", track: "t2", start: 1 },
    ]);
    expect(next.tracks?.[0]?.clips).toHaveLength(0);
    expect(next.tracks?.[1]?.clips?.[0]).toMatchObject({ id: "c1", start: 1 });
  });

  test("moving to a track that does not exist changes nothing", () => {
    const doc = baseDoc();
    expect(() => applyEdits(doc, [{ op: "move_clip", id: "c1", track: "ghost" }])).toThrow(
      /no track/,
    );
    expect(doc.tracks?.[0]?.clips).toHaveLength(1);
  });
});

describe("clipIds", () => {
  test("ids are gathered across every track", () => {
    const doc = baseDoc();
    doc.tracks!.push({ id: "t2", kind: "audio", clips: [solid("c2", 0, 1)] });
    expect([...clipIds(doc)].sort()).toEqual(["c1", "c2"]);
  });

  test("a document with no tracks yields nothing", () => {
    expect(clipIds({}).size).toBe(0);
  });
});

describe("unknown operations", () => {
  test("a typo in `op` is reported rather than ignored", () => {
    expect(() => applyEdits(baseDoc(), [{ op: "add_clips" } as unknown as Edit])).toThrow(
      /unknown edit operation "add_clips"/,
    );
  });
});
