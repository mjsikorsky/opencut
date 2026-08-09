/**
 * Pure geometry for placing a source inside the canvas.
 *
 * None of this touches the DOM, which is deliberate: layout is where the
 * subtle bugs live (a `cover` that letterboxes, a transform that scales about
 * the wrong origin), and it is far cheaper to catch those in a unit test than
 * by staring at a rendered frame.
 */

import type { Effect, Fit, ResolvedClip, ResolvedDocument } from "@opencut/schema";
import { colorToCss } from "@opencut/schema";

export interface Size {
  width: number;
  height: number;
}

/** An axis-aligned destination rectangle in canvas pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Fit `source` into `dest` according to `fit`, returning a rect centred in the
 * destination box.
 *
 * A degenerate source (zero width or height, which is what a video element
 * reports before metadata arrives) falls back to filling the box rather than
 * producing NaNs that would silently blank the frame.
 */
export function fitRect(source: Size, dest: Size, fit: Fit): Rect {
  const centred = (w: number, h: number): Rect => ({
    x: (dest.width - w) / 2,
    y: (dest.height - h) / 2,
    width: w,
    height: h,
  });

  if (source.width <= 0 || source.height <= 0) {
    return centred(dest.width, dest.height);
  }

  switch (fit) {
    case "fill":
      return centred(dest.width, dest.height);
    case "none":
      return centred(source.width, source.height);
    case "cover": {
      const scale = Math.max(dest.width / source.width, dest.height / source.height);
      return centred(source.width * scale, source.height * scale);
    }
    case "contain":
    default: {
      const scale = Math.min(dest.width / source.width, dest.height / source.height);
      return centred(source.width * scale, source.height * scale);
    }
  }
}

/**
 * Translation in canvas pixels for a clip's normalised transform.
 *
 * `x` is a fraction of canvas width and `y` a fraction of canvas height, so a
 * document composed at 1080p lands in the same place when rendered at 4K.
 */
export function translationPixels(clip: ResolvedClip, canvas: Size): { dx: number; dy: number } {
  return {
    dx: clip.transform.x * canvas.width,
    dy: clip.transform.y * canvas.height,
  };
}

/**
 * Scale factor applied to authored font sizes.
 *
 * Font sizes are authored against a 1080-tall canvas, so rendering the same
 * document at 4K has to scale text or every title comes out tiny.
 */
export const REFERENCE_HEIGHT = 1080;

export function textScale(canvas: Size): number {
  return canvas.height / REFERENCE_HEIGHT;
}

/**
 * Build the CSS `filter` value for a clip's effects.
 *
 * Returns `"none"` for an empty list because assigning an empty string to
 * `ctx.filter` is a no-op in some engines and resets it in others.
 */
export function effectsToFilter(effects: Effect[]): string {
  if (effects.length === 0) return "none";
  const parts: string[] = [];
  for (const effect of effects) {
    switch (effect.type) {
      case "blur":
        parts.push(`blur(${Math.max(0, effect.radius)}px)`);
        break;
      case "brightness":
        parts.push(`brightness(${Math.max(0, effect.amount)})`);
        break;
      case "contrast":
        parts.push(`contrast(${Math.max(0, effect.amount)})`);
        break;
      case "saturate":
        parts.push(`saturate(${Math.max(0, effect.amount)})`);
        break;
      case "grayscale":
        parts.push(`grayscale(${Math.min(1, Math.max(0, effect.amount))})`);
        break;
    }
  }
  return parts.length > 0 ? parts.join(" ") : "none";
}

/** Canvas `font` shorthand for a text clip at a given canvas size. */
export function textFont(
  source: { font_weight?: number; font_size?: number; font_family?: string },
  canvas: Size,
): string {
  const weight = source.font_weight ?? 600;
  const size = (source.font_size ?? 64) * textScale(canvas);
  const family = source.font_family ?? "Inter, sans-serif";
  return `${weight} ${size}px ${family}`;
}

/**
 * Greedy word wrap.
 *
 * `measure` is injected so this stays testable without a canvas context.
 * Explicit newlines in the source are honoured, and a single word longer than
 * the line box is emitted on its own line rather than being dropped.
 */
export function wrapText(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.trim() === "") {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = current === "" ? word : `${current} ${word}`;
      if (measure(candidate) <= maxWidth || current === "") {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current !== "") lines.push(current);
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * Baseline y positions for a block of wrapped text, vertically centred on
 * `centerY`.
 */
export function textBaselines(
  lineCount: number,
  lineHeightPx: number,
  centerY: number,
): number[] {
  const blockHeight = lineCount * lineHeightPx;
  const top = centerY - blockHeight / 2;
  return Array.from({ length: lineCount }, (_, i) => top + lineHeightPx * (i + 0.5));
}

/** Canvas `textAlign` plus the x anchor for a given alignment. */
export function textAnchor(
  align: "left" | "center" | "right",
  canvas: Size,
  marginFraction = 0.08,
): { textAlign: CanvasTextAlign; x: number } {
  const margin = canvas.width * marginFraction;
  switch (align) {
    case "left":
      return { textAlign: "left", x: margin };
    case "right":
      return { textAlign: "right", x: canvas.width - margin };
    case "center":
    default:
      return { textAlign: "center", x: canvas.width / 2 };
  }
}

/** Background fill for the whole canvas. */
export function backgroundCss(doc: ResolvedDocument): string {
  return colorToCss(doc.canvas.background);
}

/**
 * Every asset the renderer must have loaded before it can draw a single frame.
 *
 * Preloading is what makes headless rendering deterministic: the first frame
 * must not race a video that is still fetching.
 */
export function requiredAssetIds(doc: ResolvedDocument): string[] {
  const ids = new Set<string>();
  for (const track of doc.tracks) {
    if (!track.enabled || track.hidden || track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (clip.source.type === "media") ids.add(clip.source.asset);
    }
  }
  return [...ids];
}
