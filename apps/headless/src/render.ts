/**
 * Render orchestration.
 *
 * Starts the local origin, launches Chromium, walks the frame range, and
 * streams the result through ffmpeg. Everything that can fail is wrapped so a
 * dead browser or a broken encoder produces a message rather than a hang.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

import { chromium, type Browser, type Page } from "playwright-core";

import {
  effectiveDuration,
  framesForDuration,
  frameToSeconds,
  resolveDocument,
  type Asset,
  type Document,
} from "@opencut/schema";

import { buildAudioGraph } from "./audio.ts";
import { checkFfmpeg, isStillOutput, startEncoder } from "./encode.ts";
import { FrameQueue, FrameSequencer, frameRangeFor } from "./frames.ts";
import { startHarnessServer, type AssetRoute } from "./server.ts";

export interface RenderOptions {
  document: Document;
  /** Directory that relative asset paths resolve against. */
  baseDir: string;
  output: string;
  fps?: number;
  width?: number;
  height?: number;
  crf: number;
  preset: string;
  /** Timeline sub-range to render, in seconds. */
  range?: { start: number; end: number };
  /** Render a single frame at this time instead of a movie. */
  still?: number;
  noAudio: boolean;
  concurrency: number;
  /** Emit newline-delimited JSON progress on stderr. */
  progress: boolean;
  ffmpegPath?: string;
  /** Browser executable override. */
  browserPath?: string;
}

export interface RenderResult {
  output: string;
  frames: number;
  durationSeconds: number;
  elapsedMs: number;
  /** Assets that could not be loaded, by id. */
  failures: Record<string, string>;
}

const PAGE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>OpenCut headless render</title>
    <style>
      html, body { margin: 0; padding: 0; background: #000; overflow: hidden; }
      #stage { display: block; }
    </style>
  </head>
  <body>
    <canvas id="stage"></canvas>
    <script type="module" src="/harness.js"></script>
  </body>
</html>`;

/** Bundle the harness so the page can load it as one plain script. */
async function bundleHarness(): Promise<string> {
  const entry = new URL("./harness.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: false,
  });
  if (!built.success) {
    const detail = built.logs.map((l) => String(l)).join("\n");
    throw new Error(`could not bundle the render harness:\n${detail}`);
  }
  const output = built.outputs[0];
  if (!output) throw new Error("harness bundle produced no output");
  return output.text();
}

/**
 * Map assets onto local URLs.
 *
 * Remote assets are left alone so the page fetches them directly; local files
 * are exposed under an opaque id rather than their real path, which keeps the
 * filesystem layout out of the page.
 */
function planAssets(
  assets: Asset[],
  baseDir: string,
): { routes: AssetRoute[]; urls: Record<string, string> } {
  const routes: AssetRoute[] = [];
  const urls: Record<string, string> = {};

  for (const asset of assets) {
    if (/^https?:\/\//i.test(asset.src) || asset.src.startsWith("data:")) {
      urls[asset.id] = asset.src;
      continue;
    }
    const path = isAbsolute(asset.src) ? asset.src : resolvePath(baseDir, asset.src);
    routes.push({ id: asset.id, path });
    urls[asset.id] = `/assets/${encodeURIComponent(asset.id)}`;
  }

  return { routes, urls };
}

/** Resolve an asset to something ffmpeg can open. */
function ffmpegSourceFor(assets: Asset[], baseDir: string): (id: string) => string | null {
  return (id: string) => {
    const asset = assets.find((a) => a.id === id);
    if (!asset) return null;
    if (/^https?:\/\//i.test(asset.src)) return asset.src;
    return isAbsolute(asset.src) ? asset.src : resolvePath(baseDir, asset.src);
  };
}

function emitProgress(enabled: boolean, payload: Record<string, unknown>): void {
  if (!enabled) return;
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

export async function render(options: RenderOptions): Promise<RenderResult> {
  const startedAt = Date.now();
  const doc = resolveDocument(options.document);

  const width = options.width ?? doc.canvas.width;
  const height =
    options.height ??
    (options.width
      ? // Preserve the authored aspect ratio, rounded to an even number of
        // lines because H.264 cannot encode odd dimensions.
        Math.max(2, Math.round((options.width * doc.canvas.height) / doc.canvas.width / 2) * 2)
      : doc.canvas.height);

  const fps = options.fps
    ? { num: Math.round(options.fps * 1000), den: 1000 }
    : doc.canvas.fps;

  const timelineDuration = effectiveDuration(doc);
  const renderWindow = options.still !== undefined
    ? { start: options.still, end: options.still + frameToSeconds(fps, 1) }
    : {
        start: options.range?.start ?? 0,
        end: Math.min(options.range?.end ?? timelineDuration, timelineDuration),
      };

  const still = options.still !== undefined || isStillOutput(options.output);
  const { first, last } = still
    ? { first: 0, last: 0 }
    : frameRangeFor(renderWindow.start, renderWindow.end, fps);
  const totalFrames = still ? 1 : Math.max(0, last - first + 1);

  if (totalFrames <= 0) {
    throw new Error("nothing to render: the frame range is empty");
  }

  const ffmpegPath = options.ffmpegPath ?? process.env.OPENCUT_FFMPEG ?? "ffmpeg";
  await checkFfmpeg(ffmpegPath);

  const audio =
    options.noAudio || still
      ? null
      : // Input 0 is the raw frame pipe, so audio files begin at input 1.
        buildAudioGraph(doc, renderWindow, ffmpegSourceFor(doc.assets, options.baseDir), 1);

  const { routes, urls } = planAssets(doc.assets, options.baseDir);
  const script = await bundleHarness();

  const encoder = startEncoder(
    { width, height, fps, output: options.output, crf: options.crf, preset: options.preset },
    audio,
    ffmpegPath,
  );

  const sequencer = new FrameSequencer({ write: (frame) => encoder.writeFrame(frame) }, first);
  let written = 0;
  let lastReported = -1;

  const server = await startHarnessServer({
    html: PAGE_HTML,
    script,
    assets: routes,
    onFrame: async (index, data) => {
      const expected = width * height * 4;
      if (data.byteLength !== expected) {
        throw new Error(
          `frame ${index} was ${data.byteLength} bytes, expected ${expected} for ${width}x${height} RGBA`,
        );
      }
      await sequencer.submit(index, data);
      written += 1;
      const percent = Math.floor((written / totalFrames) * 100);
      if (percent !== lastReported) {
        lastReported = percent;
        emitProgress(options.progress, {
          type: "progress",
          frame: written,
          total: totalFrames,
          percent,
        });
      }
    },
  });

  let browser: Browser | null = null;
  const failures: Record<string, string> = {};

  try {
    browser = await launchBrowser(options.browserPath);

    const pageCount = still ? 1 : Math.max(1, Math.min(options.concurrency, totalFrames));
    const queue = new FrameQueue(first, last);
    const pages: Page[] = [];

    for (let i = 0; i < pageCount; i += 1) {
      const page = await openPage(browser, server.origin, {
        document: options.document,
        width,
        height,
        assetUrls: urls,
        startTime: renderWindow.start,
      });
      Object.assign(failures, page.failures);
      pages.push(page.page);
    }

    emitProgress(options.progress, {
      type: "start",
      frames: totalFrames,
      width,
      height,
      fps: fps.num / fps.den,
      output: options.output,
    });

    if (still) {
      const time = options.still ?? renderWindow.start;
      await pages[0]!.evaluate(
        ([index, t]) => window.__opencutHarness!.renderFrame(index as number, t as number),
        [0, time] as const,
      );
    } else {
      await Promise.all(pages.map((page) => runWorker(page, queue, fps)));
    }

    sequencer.assertDrained();
    await encoder.finish();
  } catch (error) {
    encoder.abort();
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    await server.close();
  }

  const result: RenderResult = {
    output: options.output,
    frames: totalFrames,
    durationSeconds: still ? 0 : renderWindow.end - renderWindow.start,
    elapsedMs: Date.now() - startedAt,
    failures,
  };
  emitProgress(options.progress, { type: "done", ...result });
  return result;
}

/** Pull frames until the queue is empty. */
async function runWorker(
  page: Page,
  queue: FrameQueue,
  fps: { num: number; den: number },
): Promise<void> {
  for (;;) {
    const index = queue.take();
    if (index === null) return;
    const time = frameToSeconds(fps, index);
    await page.evaluate(
      ([i, t]) => window.__opencutHarness!.renderFrame(i as number, t as number),
      [index, time] as const,
    );
  }
}

async function openPage(
  browser: Browser,
  origin: string,
  config: {
    document: Document;
    width: number;
    height: number;
    assetUrls: Record<string, string>;
    startTime: number;
  },
): Promise<{ page: Page; failures: Record<string, string> }> {
  const context = await browser.newContext({
    viewport: { width: Math.min(config.width, 1280), height: Math.min(config.height, 720) },
    // Autoplay is irrelevant here — every video is seeked, never played — but
    // a blocked media element never reaches HAVE_CURRENT_DATA.
    bypassCSP: true,
  });
  const page = await context.newPage();

  page.on("pageerror", (error) => {
    process.stderr.write(`page error: ${error.message}\n`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      process.stderr.write(`page console: ${message.text()}\n`);
    }
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.__opencutHarness), null, { timeout: 30_000 });

  const result = await page.evaluate(
    (cfg) => window.__opencutHarness!.init(cfg as never),
    config as never,
  );

  return { page, failures: (result as { failures: Record<string, string> }).failures };
}

/**
 * Launch Chromium, preferring an explicit path, then Playwright's own
 * download, then a system browser.
 */
async function launchBrowser(explicitPath?: string): Promise<Browser> {
  const executablePath =
    explicitPath ?? process.env.OPENCUT_CHROMIUM ?? process.env.CHROME_PATH ?? undefined;

  const args = [
    // Deterministic output: no GPU variance between machines, no throttling
    // of a page that is never in the foreground.
    "--disable-gpu",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    // Large canvases and long timelines both push past the default heap.
    "--js-flags=--max-old-space-size=4096",
  ];

  try {
    return await chromium.launch({ headless: true, executablePath, args });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not launch Chromium: ${message}\n` +
        "Install it with `bunx playwright install chromium`, or point OPENCUT_CHROMIUM at an existing build.",
    );
  }
}

/** Write a document to a temp file and return its directory, for stdin input. */
export function stageStdinDocument(json: string): { path: string; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "opencut-"));
  const path = join(dir, "document.json");
  writeFileSync(path, json);
  return {
    path,
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export { dirname, framesForDuration };
