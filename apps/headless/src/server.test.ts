import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mimeFor, parseRange, startHarnessServer } from "./server.ts";

describe("mimeFor", () => {
  test("media types are recognised so the browser will decode them", () => {
    expect(mimeFor("/a/b.mp4")).toBe("video/mp4");
    expect(mimeFor("/a/b.WEBM")).toBe("video/webm");
    expect(mimeFor("/a/b.png")).toBe("image/png");
    expect(mimeFor("/a/b.mp3")).toBe("audio/mpeg");
  });

  test("an unknown type falls back to a generic binary type", () => {
    expect(mimeFor("/a/b.xyz")).toBe("application/octet-stream");
  });
});

describe("parseRange", () => {
  test("a bounded range is inclusive at both ends", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
  });

  test("an open-ended range runs to the last byte", () => {
    expect(parseRange("bytes=500-", 1000)).toEqual({ start: 500, end: 999 });
  });

  test("a suffix range counts back from the end, which is how MP4 finds its moov atom", () => {
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
  });

  test("a suffix larger than the file clamps to the whole file", () => {
    expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  test("an end past the file clamps rather than reading out of bounds", () => {
    expect(parseRange("bytes=900-5000", 1000)).toEqual({ start: 900, end: 999 });
  });

  test("no header means serve the whole file", () => {
    expect(parseRange(undefined, 1000)).toBeNull();
  });

  test("malformed and unsatisfiable ranges are refused", () => {
    expect(parseRange("bytes=", 1000)).toBeNull();
    expect(parseRange("items=0-10", 1000)).toBeNull();
    expect(parseRange("bytes=0-10,20-30", 1000)).toBeNull();
    expect(parseRange("bytes=99-10", 1000)).toBeNull();
    expect(parseRange("bytes=2000-", 1000)).toBeNull();
  });
});

describe("startHarnessServer", () => {
  const noFrames = async () => {};

  test("the page, script and a registered asset are all reachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencut-server-"));
    const assetPath = join(dir, "clip.mp4");
    writeFileSync(assetPath, "0123456789");

    const server = await startHarnessServer({
      html: "<html>stage</html>",
      script: "globalThis.ok = 1;",
      assets: [{ id: "a1", path: assetPath }],
      onFrame: noFrames,
    });

    try {
      expect(server.origin).toStartWith("http://127.0.0.1:");

      const page = await fetch(`${server.origin}/`);
      expect(await page.text()).toBe("<html>stage</html>");
      expect(page.headers.get("content-type")).toStartWith("text/html");

      const script = await fetch(`${server.origin}/harness.js`);
      expect(await script.text()).toBe("globalThis.ok = 1;");

      const asset = await fetch(`${server.origin}/assets/a1`);
      expect(await asset.text()).toBe("0123456789");
      expect(asset.headers.get("accept-ranges")).toBe("bytes");
      expect(asset.headers.get("content-type")).toBe("video/mp4");
    } finally {
      await server.close();
    }
  });

  test("range requests return 206 with just the requested bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencut-server-"));
    const assetPath = join(dir, "clip.bin");
    writeFileSync(assetPath, "0123456789");

    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [{ id: "a1", path: assetPath }],
      onFrame: noFrames,
    });

    try {
      const response = await fetch(`${server.origin}/assets/a1`, {
        headers: { range: "bytes=2-4" },
      });
      expect(response.status).toBe(206);
      expect(await response.text()).toBe("234");
      expect(response.headers.get("content-range")).toBe("bytes 2-4/10");
    } finally {
      await server.close();
    }
  });

  test("only registered ids are served, so the filesystem stays closed", async () => {
    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [],
      onFrame: noFrames,
    });

    try {
      expect((await fetch(`${server.origin}/assets/a1`)).status).toBe(404);
      expect((await fetch(`${server.origin}/assets/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
      expect((await fetch(`${server.origin}/nope`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  test("a posted frame reaches the handler with its index and bytes intact", async () => {
    const received: Array<{ index: number; bytes: number[] }> = [];
    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [],
      onFrame: async (index, data) => {
        received.push({ index, bytes: [...data] });
      },
    });

    try {
      const response = await fetch(`${server.origin}/frame/7`, {
        method: "POST",
        body: new Uint8Array([1, 2, 3, 255]),
      });
      expect(response.status).toBe(204);
      expect(received).toEqual([{ index: 7, bytes: [1, 2, 3, 255] }]);
    } finally {
      await server.close();
    }
  });

  test("the response is withheld until the frame handler resolves", async () => {
    let released = false;
    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [],
      onFrame: async () => {
        await new Promise((r) => setTimeout(r, 30));
        released = true;
      },
    });

    try {
      await fetch(`${server.origin}/frame/0`, { method: "POST", body: new Uint8Array([0]) });
      // If the server answered early this would still be false, and the page
      // would race ahead of the encoder.
      expect(released).toBe(true);
    } finally {
      await server.close();
    }
  });

  test("a frame handler error surfaces as a failed request, not a hang", async () => {
    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [],
      onFrame: async () => {
        throw new Error("encoder died");
      },
    });

    try {
      const response = await fetch(`${server.origin}/frame/0`, {
        method: "POST",
        body: new Uint8Array([0]),
      });
      expect(response.status).toBe(500);
      expect(await response.text()).toContain("encoder died");
    } finally {
      await server.close();
    }
  });

  test("a bad frame index is rejected", async () => {
    const server = await startHarnessServer({
      html: "",
      script: "",
      assets: [],
      onFrame: noFrames,
    });

    try {
      const response = await fetch(`${server.origin}/frame/oops`, {
        method: "POST",
        body: new Uint8Array([0]),
      });
      expect(response.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});
