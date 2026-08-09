/**
 * @opencut/renderer — draws an OpenCut document onto a canvas.
 *
 * This is the single visual authority. The editor preview and the headless
 * renderer both drive this class, which is what makes "what you see is what
 * you export" true by construction rather than by discipline.
 *
 * The API is pull-based: ask for a timestamp, get that exact frame. Nothing
 * here depends on wall-clock time, so a render is deterministic and
 * reproducible.
 */

import {
  effectiveDuration,
  framesForDuration,
  frameToSeconds,
  opacityAt,
  resolveDocument,
  sourceTimeAt,
  videoClipsAt,
  colorToCss,
  type Asset,
  type Document,
  type ResolvedClip,
  type ResolvedDocument,
} from "@opencut/schema";

import {
  backgroundCss,
  effectsToFilter,
  fitRect,
  requiredAssetIds,
  textAnchor,
  textBaselines,
  textFont,
  textScale,
  translationPixels,
  wrapText,
  type Size,
} from "./layout.ts";
import { loadAsset, mediaSize, seekVideo, type AssetResolver, type LoadedMedia } from "./media.ts";

export * from "./layout.ts";
export * from "./media.ts";

export interface RendererOptions {
  document: Document;
  /** Canvas to draw into. One is created when omitted. */
  canvas?: HTMLCanvasElement;
  /** Override the output size. Defaults to the document canvas. */
  width?: number;
  height?: number;
  /** Turns an asset into a loadable URL. Defaults to using `asset.src` as-is. */
  resolveAsset?: AssetResolver;
  /** Called as assets load, for progress reporting. */
  onAssetLoaded?: (id: string, loaded: number, total: number) => void;
}

/** Width of the text column, as a fraction of canvas width. */
const TEXT_COLUMN = 0.84;

export class DocumentRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly doc: ResolvedDocument;
  readonly size: Size;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly resolveAsset: AssetResolver;
  private readonly onAssetLoaded?: RendererOptions["onAssetLoaded"];
  private readonly media = new Map<string, LoadedMedia>();
  private readonly failed = new Map<string, string>();
  private prepared = false;

  constructor(options: RendererOptions) {
    this.doc = resolveDocument(options.document);
    this.size = {
      width: options.width ?? this.doc.canvas.width,
      height: options.height ?? this.doc.canvas.height,
    };

    this.canvas = options.canvas ?? document.createElement("canvas");
    this.canvas.width = this.size.width;
    this.canvas.height = this.size.height;

    const ctx = this.canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    if (!ctx) throw new Error("could not acquire a 2d canvas context");
    this.ctx = ctx;

    this.resolveAsset = options.resolveAsset ?? ((asset: Asset) => asset.src);
    this.onAssetLoaded = options.onAssetLoaded;
  }

  /** Output length in seconds. */
  get duration(): number {
    return effectiveDuration(this.doc);
  }

  /** Total frames at the document frame rate. */
  get frameCount(): number {
    return framesForDuration(this.doc.canvas.fps, this.duration);
  }

  /** Timestamp of a frame index. */
  timeOfFrame(frame: number): number {
    return frameToSeconds(this.doc.canvas.fps, frame);
  }

  /** Assets that failed to load, by asset id. Rendering continues without them. */
  get failures(): ReadonlyMap<string, string> {
    return this.failed;
  }

  /**
   * Load every visual asset the timeline references.
   *
   * Must complete before the first frame, otherwise early frames race the
   * network and the render is no longer reproducible.
   */
  async prepare(): Promise<void> {
    if (this.prepared) return;
    const ids = requiredAssetIds(this.doc);
    const assets = ids
      .map((id) => this.doc.assets.find((a) => a.id === id))
      .filter((a): a is Asset => Boolean(a));

    let loaded = 0;
    // Sequential rather than parallel: a timeline can reference dozens of
    // large files, and decoding them all at once is a reliable way to have the
    // browser evict the ones already decoded.
    for (const asset of assets) {
      try {
        this.media.set(asset.id, await loadAsset(asset, this.resolveAsset));
      } catch (error) {
        this.failed.set(asset.id, error instanceof Error ? error.message : String(error));
      }
      this.onAssetLoaded?.(asset.id, ++loaded, assets.length);
    }
    this.prepared = true;
  }

  /**
   * Position every media element for timeline time `t`.
   *
   * Split from `draw` so a caller can seek and paint separately, and so the
   * headless renderer can await all seeks before touching the canvas.
   */
  async seek(t: number): Promise<void> {
    const clips = videoClipsAt(this.doc, t);
    for (const clip of clips) {
      if (clip.source.type !== "media") continue;
      const media = this.media.get(clip.source.asset);
      if (!media || media.kind !== "video") continue;
      const sourceTime = sourceTimeAt(clip, t);
      if (sourceTime === null) continue;
      await seekVideo(media.element, sourceTime);
    }
  }

  /** Paint the frame at timeline time `t`. Assumes `seek(t)` already ran. */
  draw(t: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.filter = "none";
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = backgroundCss(this.doc);
    ctx.fillRect(0, 0, this.size.width, this.size.height);
    ctx.restore();

    for (const clip of videoClipsAt(this.doc, t)) {
      const alpha = opacityAt(clip, t);
      if (alpha <= 0) continue;
      this.drawClip(clip, alpha);
    }
  }

  /** Convenience: seek then draw. */
  async renderFrame(t: number): Promise<void> {
    await this.seek(t);
    this.draw(t);
  }

  /** Raw RGBA bytes of the current canvas contents. */
  readPixels(): Uint8ClampedArray {
    return this.ctx.getImageData(0, 0, this.size.width, this.size.height).data;
  }

  private drawClip(clip: ResolvedClip, alpha: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.filter = effectsToFilter(clip.effects);

    // Transform about the canvas centre so rotation and scale behave the way
    // an author expects when they nudge a clip off-centre.
    const { dx, dy } = translationPixels(clip, this.size);
    ctx.translate(this.size.width / 2 + dx, this.size.height / 2 + dy);
    if (clip.transform.rotation !== 0) {
      ctx.rotate((clip.transform.rotation * Math.PI) / 180);
    }
    if (clip.transform.scale_x !== 1 || clip.transform.scale_y !== 1) {
      ctx.scale(clip.transform.scale_x, clip.transform.scale_y);
    }
    ctx.translate(-this.size.width / 2, -this.size.height / 2);

    switch (clip.source.type) {
      case "solid":
        ctx.fillStyle = colorToCss(clip.source.color);
        ctx.fillRect(0, 0, this.size.width, this.size.height);
        break;
      case "media":
        this.drawMedia(clip);
        break;
      case "text":
        this.drawText(clip);
        break;
    }

    ctx.restore();
  }

  private drawMedia(clip: ResolvedClip): void {
    if (clip.source.type !== "media") return;
    const media = this.media.get(clip.source.asset);
    // A missing asset leaves a hole rather than aborting: one broken file
    // should not cost an hour-long render.
    if (!media) return;

    const rect = fitRect(mediaSize(media), this.size, clip.fit);
    // A source that reports no dimensions yet would draw nothing; skip it
    // instead of throwing from drawImage.
    if (rect.width <= 0 || rect.height <= 0) return;

    this.ctx.drawImage(media.element, rect.x, rect.y, rect.width, rect.height);
  }

  private drawText(clip: ResolvedClip): void {
    if (clip.source.type !== "text") return;
    const source = clip.source;
    const { ctx } = this;

    ctx.font = textFont(source, this.size);
    ctx.fillStyle = colorToCss(source.color ?? { r: 255, g: 255, b: 255, a: 1 });
    ctx.textBaseline = "middle";

    const align = source.align ?? "center";
    const anchor = textAnchor(align, this.size);
    ctx.textAlign = anchor.textAlign;

    const maxWidth = this.size.width * TEXT_COLUMN;
    const lines = wrapText(source.content, maxWidth, (s) => ctx.measureText(s).width);
    const lineHeightPx =
      (source.font_size ?? 64) * textScale(this.size) * (source.line_height ?? 1.2);
    const baselines = textBaselines(lines.length, lineHeightPx, this.size.height / 2);

    lines.forEach((line, i) => {
      ctx.fillText(line, anchor.x, baselines[i] ?? 0);
    });
  }
}

/** Create a renderer with its assets already loaded. */
export async function createRenderer(options: RendererOptions): Promise<DocumentRenderer> {
  const renderer = new DocumentRenderer(options);
  await renderer.prepare();
  return renderer;
}
