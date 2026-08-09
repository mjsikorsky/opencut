/**
 * End-to-end test against the real MCP server over stdio.
 *
 * This deliberately uses the SDK client rather than poking at internals: the
 * thing worth testing is that a normal MCP client can discover the tools and
 * drive a document through them. It shells out to the real `opencut` binary,
 * so it is skipped when that has not been built.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { findBinary, runCli } from "./cli.ts";

const ENTRY = new URL("./index.ts", import.meta.url).pathname;

let binary: string;
let available = false;
let workspace: string;
let client: Client;

/** Flatten a tool result's text content, which is all these tools return. */
function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { text: textOf(result), isError: Boolean((result as { isError?: boolean }).isError) };
}

beforeAll(async () => {
  binary = findBinary();
  available = (await runCli(binary, ["--version"], { timeoutMs: 10_000 })).code === 0;
  if (!available) return;

  workspace = mkdtempSync(join(tmpdir(), "opencut-mcp-"));

  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY],
      env: { ...process.env, OPENCUT_BIN: binary, OPENCUT_WORKSPACE: workspace } as Record<
        string,
        string
      >,
    }),
  );
});

afterAll(async () => {
  if (!available) return;
  await client?.close();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

describe.if(true)("opencut MCP server", () => {
  test("the tool list covers the whole document lifecycle", async () => {
    if (!available) return;
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "opencut_create_document",
      "opencut_edit_document",
      "opencut_probe_media",
      "opencut_read_document",
      "opencut_render",
      "opencut_schema",
      "opencut_validate",
    ]);
  });

  test("every tool describes itself and its inputs", async () => {
    if (!available) return;
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.description ?? "").not.toBe("");
      expect(tool.inputSchema).toBeDefined();
    }
  });

  test("the schema is served both as a tool and as a resource", async () => {
    if (!available) return;
    const viaTool = await call("opencut_schema", {});
    expect(JSON.parse(viaTool.text).title).toBeDefined();

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain("opencut://schema/document.json");

    const read = await client.readResource({ uri: "opencut://schema/document.json" });
    const first = read.contents[0];
    expect(first && "text" in first).toBe(true);
    expect(JSON.parse(String((first as { text: string }).text)).title).toBeDefined();
  });

  test("a document can be created, edited, validated and rendered", async () => {
    if (!available) return;

    const created = await call("opencut_create_document", {
      path: "project.json",
      template: "empty",
      name: "MCP test",
    });
    expect(created.isError).toBe(false);
    expect(created.text).toContain("MCP test");

    const edited = await call("opencut_edit_document", {
      path: "project.json",
      edits: [
        { op: "set_canvas", canvas: { width: 320, height: 180 } },
        {
          op: "add_clip",
          track: "v1",
          clip: {
            id: "bg",
            start: 0,
            duration: 0.5,
            source: { type: "solid", color: { r: 200, g: 30, b: 90, a: 1 } },
          },
        },
      ],
    });
    expect(edited.isError).toBe(false);
    expect(edited.text).toContain("validation: valid, no issues");

    const read = await call("opencut_read_document", { path: "project.json", summary_only: true });
    expect(read.text).toContain("320x180");

    const still = await call("opencut_render", {
      path: "project.json",
      output: "frame.png",
      still: 0.1,
    });
    expect(still.isError).toBe(false);
    expect(still.text).toContain("frame.png");
    expect(Bun.file(join(workspace, "frame.png")).size).toBeGreaterThan(0);
  }, 120_000);

  test("a failed edit reports the problem and leaves the file alone", async () => {
    if (!available) return;

    const before = await call("opencut_read_document", { path: "project.json" });
    const failed = await call("opencut_edit_document", {
      path: "project.json",
      edits: [
        { op: "set_name", name: "should not stick" },
        { op: "remove_clip", id: "ghost" },
      ],
    });

    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("no clip with id");

    const after = await call("opencut_read_document", { path: "project.json" });
    expect(after.text).toBe(before.text);
  });

  test("validation problems are surfaced rather than hidden", async () => {
    if (!available) return;

    // Two clips on one track at the same time is exactly the mistake an agent
    // makes when it forgets to add a second track.
    const overlap = await call("opencut_edit_document", {
      path: "project.json",
      edits: [
        {
          op: "add_clip",
          track: "v1",
          clip: {
            id: "over",
            start: 0.2,
            duration: 0.5,
            source: { type: "solid", color: { r: 0, g: 0, b: 0, a: 1 } },
          },
        },
      ],
    });
    expect(overlap.text.toLowerCase()).toContain("overlap");

    const validated = await call("opencut_validate", { path: "project.json" });
    expect(validated.isError).toBe(true);

    await call("opencut_edit_document", {
      path: "project.json",
      edits: [{ op: "remove_clip", id: "over" }],
    });
  });

  test("a dry run reports the command without producing a file", async () => {
    if (!available) return;
    const result = await call("opencut_render", {
      path: "project.json",
      output: "never.mp4",
      dry_run: true,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("--concurrency");
    expect(Bun.file(join(workspace, "never.mp4")).size).toBe(0);
  });

  test("probing fills in real media metadata", async () => {
    if (!available) return;

    // A tiny generated clip keeps the test hermetic; ffprobe is already a
    // dependency of the renderer.
    const media = join(workspace, "tiny.mp4");
    const made = await runCli(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=red:size=64x64:duration=0.5:rate=10",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", media,
      ],
      { timeoutMs: 60_000 },
    );
    if (made.code !== 0) return;

    writeFileSync(
      join(workspace, "probe.json"),
      JSON.stringify({
        version: 1,
        canvas: { width: 64, height: 64 },
        assets: [{ id: "m", kind: "video", src: "tiny.mp4" }],
        tracks: [
          {
            id: "v1",
            kind: "video",
            clips: [{ id: "c", start: 0, duration: 0.5, source: { type: "media", asset: "m" } }],
          },
        ],
      }),
    );

    const probed = await call("opencut_probe_media", { path: "probe.json", in_place: true });
    expect(probed.isError).toBe(false);

    const doc = JSON.parse(await Bun.file(join(workspace, "probe.json")).text());
    expect(doc.assets[0].width).toBe(64);
    expect(doc.assets[0].duration).toBeGreaterThan(0);
  }, 120_000);

  test("an unreadable document produces an error, not a crash", async () => {
    if (!available) return;
    const result = await call("opencut_read_document", { path: "missing.json" });
    expect(result.isError).toBe(true);
  });
});
