/**
 * The local origin the render page runs on.
 *
 * Serving over HTTP rather than `file://` matters for three reasons: the
 * canvas stays untainted so pixels can be read back, `<video>` gets byte-range
 * requests so seeking is cheap instead of a full download each time, and the
 * page has somewhere to POST finished frames.
 *
 * Frames come back as raw RGBA in the body of `POST /frame/:index`. The
 * response is deliberately held until the encoder has accepted the bytes,
 * which turns ffmpeg's backpressure into browser-side backpressure for free.
 */

import { createReadStream, statSync } from "node:fs";
import { extname, resolve as resolvePath } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".js": "text/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

export function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Parse a single-range `Range` header.
 *
 * Only the single-range form is handled, which is all a media element ever
 * sends. Anything else returns null and the caller serves the whole file.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;

  let start: number;
  let end: number;
  if (rawStart === "") {
    // `bytes=-500` means the final 500 bytes.
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

export interface AssetRoute {
  /** Path segment the page requests, e.g. `a3`. */
  id: string;
  /** Path on disk. */
  path: string;
}

export interface HarnessServerOptions {
  /** Page HTML. */
  html: string;
  /** Bundled harness script served at `/harness.js`. */
  script: string;
  /** Local files exposed under `/assets/:id`. */
  assets: AssetRoute[];
  /**
   * Called with each frame the page produces. The HTTP response is withheld
   * until this resolves, so returning a slow promise throttles the renderer.
   */
  onFrame: (index: number, data: Buffer) => Promise<void>;
}

export interface HarnessServer {
  readonly origin: string;
  close(): Promise<void>;
}

/**
 * Serve the render page and its assets on an ephemeral loopback port.
 *
 * Binding to 127.0.0.1 keeps a render from exposing the user's filesystem to
 * the local network.
 */
export async function startHarnessServer(options: HarnessServerOptions): Promise<HarnessServer> {
  const assets = new Map(options.assets.map((a) => [a.id, resolvePath(a.path)]));

  const server = createServer((req, res) => {
    handle(req, res, options, assets).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  // Frame POSTs are large and frequent; the default 5s idle timeout would cut
  // a slow encode off mid-render.
  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => ready());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("harness server did not bind to a port");
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: HarnessServerOptions,
  assets: Map<string, string>,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "POST" && url.pathname.startsWith("/frame/")) {
    const index = Number(url.pathname.slice("/frame/".length));
    if (!Number.isInteger(index) || index < 0) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad frame index");
      return;
    }
    const body = await readBody(req);
    await options.onFrame(index, body);
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(options.html);
    return;
  }

  if (url.pathname === "/harness.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    res.end(options.script);
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    const id = decodeURIComponent(url.pathname.slice("/assets/".length));
    const path = assets.get(id);
    // Only ids registered up front are served; the request path is never
    // joined onto a directory, so there is no traversal to escape from.
    if (!path) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveFile(req, res, path);
    return;
  }

  res.writeHead(404);
  res.end();
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function serveFile(req: IncomingMessage, res: ServerResponse, path: string): void {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    res.writeHead(404);
    res.end();
    return;
  }

  const type = mimeFor(path);
  const range = parseRange(req.headers.range, size);

  if (!range) {
    res.writeHead(200, {
      "content-type": type,
      "content-length": String(size),
      "accept-ranges": "bytes",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(path).pipe(res);
    return;
  }

  res.writeHead(206, {
    "content-type": type,
    "content-length": String(range.end - range.start + 1),
    "content-range": `bytes ${range.start}-${range.end}/${size}`,
    "accept-ranges": "bytes",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(path, { start: range.start, end: range.end }).pipe(res);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.closeAllConnections?.();
    server.close(() => resolveClose());
  });
}
