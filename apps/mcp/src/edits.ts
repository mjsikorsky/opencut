/**
 * Document edit operations.
 *
 * An agent building a video needs to make many small changes, and doing that
 * by rewriting the whole JSON each time is both wasteful and easy to get
 * wrong. These operations are small, explicit, and applied to a deep copy, so
 * a batch that fails halfway leaves the file untouched.
 *
 * Nothing here decides whether the result is *valid* — that judgement belongs
 * to the Rust validator, which runs after the batch is applied.
 */

import type { Asset, Canvas, Clip, Document, Track } from "@opencut/schema";

/**
 * A document with the collections guaranteed present.
 *
 * The wire format leaves `assets`, `tracks` and `clips` optional because the
 * Rust side defaults them. Filling them in once on the way in is far less
 * error-prone than defending against `undefined` at every edit.
 */
type EditableTrack = Omit<Track, "clips"> & { clips: Clip[] };
type EditableDocument = Omit<Document, "canvas" | "assets" | "tracks"> & {
  canvas: Canvas;
  assets: Asset[];
  tracks: EditableTrack[];
};

const DEFAULT_CANVAS: Canvas = { width: 1920, height: 1080 };

function normalise(doc: Document): EditableDocument {
  return {
    ...doc,
    canvas: doc.canvas ?? { ...DEFAULT_CANVAS },
    assets: doc.assets ?? [],
    tracks: (doc.tracks ?? []).map((track) => ({ ...track, clips: track.clips ?? [] })),
  };
}

export type Edit =
  | { op: "set_canvas"; canvas: Partial<Document["canvas"]> }
  | { op: "set_name"; name: string }
  | { op: "add_asset"; asset: Asset }
  | { op: "remove_asset"; id: string }
  | { op: "add_track"; track: Omit<Track, "clips"> & { clips?: Clip[] } }
  | { op: "remove_track"; id: string }
  | { op: "update_track"; id: string; patch: Partial<Omit<Track, "id" | "clips">> }
  | { op: "add_clip"; track: string; clip: Clip }
  | { op: "remove_clip"; id: string }
  | { op: "update_clip"; id: string; patch: Partial<Omit<Clip, "id">> }
  | { op: "move_clip"; id: string; track?: string; start?: number };

export class EditError extends Error {}

/** Deep copy so a failed batch cannot leave a half-applied document behind. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

function findTrack(doc: EditableDocument, id: string): EditableTrack {
  const track = doc.tracks.find((t) => t.id === id);
  if (!track) {
    const known = doc.tracks.map((t) => t.id).join(", ") || "none";
    throw new EditError(`no track with id "${id}" (tracks: ${known})`);
  }
  return track;
}

function findClip(doc: EditableDocument, id: string): { track: EditableTrack; index: number } {
  for (const track of doc.tracks) {
    const index = track.clips.findIndex((c) => c.id === id);
    if (index !== -1) return { track, index };
  }
  throw new EditError(`no clip with id "${id}"`);
}

/** Every clip id in the document, used to keep ids unique. */
export function clipIds(doc: Document): Set<string> {
  const ids = new Set<string>();
  for (const track of doc.tracks ?? []) {
    for (const clip of track.clips ?? []) ids.add(clip.id);
  }
  return ids;
}

/**
 * Apply one edit in place.
 *
 * Errors are thrown rather than collected: a batch that references a missing
 * clip is a mistake worth stopping for, not something to partially honour.
 */
function applyOne(doc: EditableDocument, edit: Edit): void {
  switch (edit.op) {
    case "set_canvas":
      doc.canvas = { ...doc.canvas, ...edit.canvas };
      return;

    case "set_name":
      doc.name = edit.name;
      return;

    case "add_asset": {
      if (doc.assets.some((a) => a.id === edit.asset.id)) {
        throw new EditError(`an asset with id "${edit.asset.id}" already exists`);
      }
      doc.assets.push(edit.asset);
      return;
    }

    case "remove_asset": {
      const before = doc.assets.length;
      doc.assets = doc.assets.filter((a) => a.id !== edit.id);
      if (doc.assets.length === before) {
        throw new EditError(`no asset with id "${edit.id}"`);
      }
      // Clips pointing at it are left in place on purpose: the validator will
      // report them, which is more informative than silently deleting work.
      return;
    }

    case "add_track": {
      if (doc.tracks.some((t) => t.id === edit.track.id)) {
        throw new EditError(`a track with id "${edit.track.id}" already exists`);
      }
      doc.tracks.push({ ...edit.track, clips: edit.track.clips ?? [] });
      return;
    }

    case "remove_track": {
      const before = doc.tracks.length;
      doc.tracks = doc.tracks.filter((t) => t.id !== edit.id);
      if (doc.tracks.length === before) throw new EditError(`no track with id "${edit.id}"`);
      return;
    }

    case "update_track": {
      const track = findTrack(doc, edit.id);
      Object.assign(track, edit.patch);
      return;
    }

    case "add_clip": {
      const track = findTrack(doc, edit.track);
      if (clipIds(doc).has(edit.clip.id)) {
        throw new EditError(`a clip with id "${edit.clip.id}" already exists`);
      }
      track.clips.push(edit.clip);
      // Keeping clips sorted makes the JSON readable and overlap reports
      // easier to follow; ordering has no effect on rendering.
      track.clips.sort((a, b) => a.start - b.start);
      return;
    }

    case "remove_clip": {
      const { track, index } = findClip(doc, edit.id);
      track.clips.splice(index, 1);
      return;
    }

    case "update_clip": {
      const { track, index } = findClip(doc, edit.id);
      const clip = track.clips[index]!;
      // Transform and source are merged rather than replaced so a patch can
      // nudge one field without restating the whole object.
      const patch = { ...edit.patch };
      if (patch.transform) patch.transform = { ...clip.transform, ...patch.transform };
      Object.assign(clip, patch);
      track.clips.sort((a, b) => a.start - b.start);
      return;
    }

    case "move_clip": {
      const { track, index } = findClip(doc, edit.id);
      const clip = track.clips[index]!;
      if (edit.start !== undefined) clip.start = edit.start;
      if (edit.track !== undefined && edit.track !== track.id) {
        const target = findTrack(doc, edit.track);
        track.clips.splice(index, 1);
        target.clips.push(clip);
        target.clips.sort((a, b) => a.start - b.start);
      } else {
        track.clips.sort((a, b) => a.start - b.start);
      }
      return;
    }

    default: {
      const unknown = edit as { op?: string };
      throw new EditError(`unknown edit operation "${unknown.op ?? "?"}"`);
    }
  }
}

/** Apply a batch atomically, returning a new document. */
export function applyEdits(doc: Document, edits: Edit[]): Document {
  const next = normalise(clone(doc));
  edits.forEach((edit, i) => {
    try {
      applyOne(next, edit);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new EditError(`edit ${i + 1} (${edit.op}): ${message}`);
    }
  });
  return next;
}

/** Short human summary of what a batch did, for the tool response. */
export function describeEdits(edits: Edit[]): string {
  return edits.map((e, i) => `${i + 1}. ${e.op}`).join(", ");
}
