/**
 * Browser-side render harness.
 *
 * Bundled and injected into the page by the headless renderer. It owns exactly
 * one job: given a frame index, produce that frame's pixels and POST them
 * back. All scheduling lives on the driver side, so the page never renders
 * ahead of what the encoder can absorb.
 *
 * This deliberately drives `@opencut/renderer`, the same class the editor
 * preview uses, which is what keeps the export faithful to what the user saw.
 */

import { DocumentRenderer } from "@opencut/renderer";
import type { Asset, Document } from "@opencut/schema";

export interface HarnessConfig {
  document: Document;
  width: number;
  height: number;
  /** Maps asset id to the URL the local server exposes it on. */
  assetUrls: Record<string, string>;
  /** Timeline time of the first frame, in seconds. */
  startTime: number;
}

export interface HarnessApi {
  init(config: HarnessConfig): Promise<{ failures: Record<string, string> }>;
  /** Render frame `index` (relative to `startTime`) and POST it back. */
  renderFrame(index: number, time: number): Promise<void>;
  /** Render a frame and return it as a data URL, for stills and debugging. */
  snapshot(time: number): Promise<string>;
}

declare global {
  interface Window {
    __opencutHarness?: HarnessApi;
  }
}

let renderer: DocumentRenderer | null = null;

async function init(config: HarnessConfig): Promise<{ failures: Record<string, string> }> {
  const canvas = document.getElementById("stage");
  if (!(canvas instanceof HTMLCanvasElement)) {
    throw new Error("render stage canvas is missing from the page");
  }

  renderer = new DocumentRenderer({
    document: config.document,
    canvas,
    width: config.width,
    height: config.height,
    resolveAsset: (asset: Asset) => config.assetUrls[asset.id] ?? asset.src,
  });

  await renderer.prepare();

  // Fonts must be settled before the first frame or early titles render in a
  // fallback face and the output changes halfway through.
  if (document.fonts?.ready) {
    await document.fonts.ready;
  }

  return { failures: Object.fromEntries(renderer.failures) };
}

async function renderFrame(index: number, time: number): Promise<void> {
  if (!renderer) throw new Error("harness used before init");

  await renderer.renderFrame(time);
  const pixels = renderer.readPixels();

  // The response is withheld by the server until the encoder has taken the
  // bytes, so awaiting this is what paces the render.
  const response = await fetch(`/frame/${index}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    // The cast is only needed because Bun's fetch types are in scope for the
    // whole package; at runtime this is a plain typed array body.
    body: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) as BodyInit,
  });

  if (!response.ok) {
    throw new Error(`frame ${index} was rejected with status ${response.status}`);
  }
}

async function snapshot(time: number): Promise<string> {
  if (!renderer) throw new Error("harness used before init");
  await renderer.renderFrame(time);
  return renderer.canvas.toDataURL("image/png");
}

window.__opencutHarness = { init, renderFrame, snapshot };
