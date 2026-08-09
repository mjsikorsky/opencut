/**
 * TypeScript view of the OpenCut document format.
 *
 * The authoritative definition lives in `crates/opencut-core`. These types are
 * a hand-maintained mirror kept honest by `src/index.test.ts`, which walks the
 * generated JSON Schema and fails if the two ever disagree about a field name,
 * a variant tag, or a required property.
 */

/** Current document format version understood by this build. */
export const SCHEMA_VERSION = 1;

/** sRGB colour with straight alpha. */
export interface Color {
  r: number;
  g: number;
  b: number;
  /** 0–1. Defaults to 1. */
  a?: number;
}

/** Rational frame rate, e.g. `{ num: 30000, den: 1001 }` for 29.97. */
export interface FrameRate {
  num: number;
  den: number;
}

export interface Canvas {
  width: number;
  height: number;
  fps?: FrameRate;
  background?: Color;
}

export type AssetKind = "video" | "image" | "audio";

export interface Asset {
  id: string;
  kind: AssetKind;
  /** Absolute path, path relative to the document, or an http(s) URL. */
  src: string;
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  has_audio?: boolean | null;
}

export type Fit = "contain" | "cover" | "fill" | "none";
export type TextAlign = "left" | "center" | "right";

/** Canvas-normalised placement: `0,0` is the centre, `0.5` is the right edge. */
export interface Transform {
  x?: number;
  y?: number;
  scale_x?: number;
  scale_y?: number;
  /** Clockwise degrees. */
  rotation?: number;
}

export type Effect =
  | { type: "blur"; radius: number }
  | { type: "brightness"; amount: number }
  | { type: "contrast"; amount: number }
  | { type: "saturate"; amount: number }
  | { type: "grayscale"; amount: number };

export type ClipSource =
  | { type: "media"; asset: string; in?: number; speed?: number }
  | {
      type: "text";
      content: string;
      font_family?: string;
      font_size?: number;
      font_weight?: number;
      color?: Color;
      align?: TextAlign;
      line_height?: number;
    }
  | { type: "solid"; color: Color };

export interface Clip {
  id: string;
  start: number;
  duration: number;
  source: ClipSource;
  transform?: Transform;
  fit?: Fit;
  opacity?: number;
  fade_in?: number;
  fade_out?: number;
  volume?: number;
  audio_fade_in?: number;
  audio_fade_out?: number;
  effects?: Effect[];
}

export type TrackKind = "video" | "audio";

export interface Track {
  id: string;
  name?: string | null;
  kind: TrackKind;
  clips?: Clip[];
  hidden?: boolean;
  muted?: boolean;
  volume?: number;
  enabled?: boolean;
}

export interface Document {
  version?: number;
  name?: string | null;
  canvas?: Canvas;
  assets?: Asset[];
  tracks?: Track[];
  duration?: number | null;
}

/**
 * A document with every optional field filled in.
 *
 * The renderer works exclusively with this shape so it never has to repeat
 * `clip.opacity ?? 1` at every use site, and so the defaults match the Rust
 * side in exactly one place.
 */
export interface ResolvedClip extends Required<Omit<Clip, "source">> {
  source: ClipSource;
  transform: Required<Transform>;
}

export interface ResolvedTrack extends Required<Omit<Track, "clips" | "name">> {
  name: string | null;
  clips: ResolvedClip[];
}

export interface ResolvedDocument {
  version: number;
  name: string | null;
  canvas: Required<Canvas> & { fps: FrameRate; background: Required<Color> };
  assets: Asset[];
  tracks: ResolvedTrack[];
  duration: number | null;
}

const DEFAULT_COLOR: Required<Color> = { r: 0, g: 0, b: 0, a: 1 };

function resolveColor(c: Color | undefined, fallback: Required<Color>): Required<Color> {
  if (!c) return fallback;
  return { r: c.r, g: c.g, b: c.b, a: c.a ?? 1 };
}

/** Apply every documented default, producing a fully specified document. */
export function resolveDocument(doc: Document): ResolvedDocument {
  const canvas = doc.canvas ?? { width: 1920, height: 1080 };
  return {
    version: doc.version ?? SCHEMA_VERSION,
    name: doc.name ?? null,
    canvas: {
      width: canvas.width,
      height: canvas.height,
      fps: canvas.fps ?? { num: 30, den: 1 },
      background: resolveColor(canvas.background, DEFAULT_COLOR),
    },
    assets: doc.assets ?? [],
    tracks: (doc.tracks ?? []).map(resolveTrack),
    duration: doc.duration ?? null,
  };
}

function resolveTrack(track: Track): ResolvedTrack {
  return {
    id: track.id,
    name: track.name ?? null,
    kind: track.kind,
    clips: (track.clips ?? []).map(resolveClip),
    hidden: track.hidden ?? false,
    muted: track.muted ?? false,
    volume: track.volume ?? 1,
    enabled: track.enabled ?? true,
  };
}

function resolveClip(clip: Clip): ResolvedClip {
  const t = clip.transform ?? {};
  return {
    id: clip.id,
    start: clip.start,
    duration: clip.duration,
    source: clip.source,
    transform: {
      x: t.x ?? 0,
      y: t.y ?? 0,
      scale_x: t.scale_x ?? 1,
      scale_y: t.scale_y ?? 1,
      rotation: t.rotation ?? 0,
    },
    fit: clip.fit ?? "contain",
    opacity: clip.opacity ?? 1,
    fade_in: clip.fade_in ?? 0,
    fade_out: clip.fade_out ?? 0,
    volume: clip.volume ?? 1,
    audio_fade_in: clip.audio_fade_in ?? 0,
    audio_fade_out: clip.audio_fade_out ?? 0,
    effects: clip.effects ?? [],
  };
}

/** Frames per second as a float. */
export function fpsValue(fps: FrameRate): number {
  return fps.num / fps.den;
}

/** Presentation timestamp of `frame`, matching `FrameRate::frame_to_seconds`. */
export function frameToSeconds(fps: FrameRate, frame: number): number {
  return (frame * fps.den) / fps.num;
}

/** Frame count covering `seconds`, matching `FrameRate::frames_for_duration`. */
export function framesForDuration(fps: FrameRate, seconds: number): number {
  if (seconds <= 0) return 0;
  const exact = (seconds * fps.num) / fps.den;
  return Math.abs(exact - Math.round(exact)) < 1e-9 ? Math.round(exact) : Math.ceil(exact);
}

/** Output length: explicit `duration`, else the furthest enabled clip end. */
export function effectiveDuration(doc: ResolvedDocument): number {
  if (doc.duration !== null) return Math.max(0, doc.duration);
  let end = 0;
  for (const track of doc.tracks) {
    if (!track.enabled) continue;
    for (const clip of track.clips) end = Math.max(end, clip.start + clip.duration);
  }
  return end;
}

/** Clip opacity including fades, matching `Clip::opacity_at`. */
export function opacityAt(clip: ResolvedClip, t: number): number {
  const local = t - clip.start;
  if (local < 0 || local >= clip.duration) return 0;
  let a = Math.min(1, Math.max(0, clip.opacity));
  if (clip.fade_in > 0 && local < clip.fade_in) a *= local / clip.fade_in;
  const remaining = clip.duration - local;
  if (clip.fade_out > 0 && remaining < clip.fade_out) {
    a *= Math.max(0, remaining / clip.fade_out);
  }
  return Math.min(1, Math.max(0, a));
}

/** Time inside the source asset for timeline time `t`. */
export function sourceTimeAt(clip: ResolvedClip, t: number): number | null {
  if (clip.source.type !== "media") return null;
  const inPoint = clip.source.in ?? 0;
  const speed = clip.source.speed ?? 1;
  return inPoint + (t - clip.start) * speed;
}

/** Video clips live at `t`, in composite order (bottom track first). */
export function videoClipsAt(doc: ResolvedDocument, t: number): ResolvedClip[] {
  const out: ResolvedClip[] = [];
  for (const track of doc.tracks) {
    if (!track.enabled || track.hidden || track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (t >= clip.start && t < clip.start + clip.duration) out.push(clip);
    }
  }
  return out;
}

export function colorToCss(c: Color): string {
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a ?? 1})`;
}
