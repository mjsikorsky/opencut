/**
 * MCP tool definitions.
 *
 * The surface is shaped around how an agent actually builds a video: create a
 * document, point it at some media, probe that media so durations are real,
 * arrange clips, check the result, render. Each tool does one of those and
 * returns enough context that the next step is obvious without another call.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Document } from "@opencut/schema";

import { runCli, runCliOrThrow } from "./cli.ts";
import { applyEdits, describeEdits, type Edit } from "./edits.ts";

/** Renders can take minutes; everything else should be near-instant. */
const QUICK_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 60 * 60_000;

export interface ToolContext {
  binary: string;
  /** Directory relative paths are resolved against. */
  workspace: string;
}

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

function failure(body: string) {
  return { content: [{ type: "text" as const, text: body }], isError: true };
}

function readDocument(path: string): Document {
  return JSON.parse(readFileSync(path, "utf8")) as Document;
}

function writeDocument(path: string, doc: Document): void {
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * Validate through the Rust binary and fold the result into a tool response.
 *
 * Warnings are reported but not fatal — an odd canvas width is worth knowing
 * about and not worth refusing to save over.
 */
async function validationSummary(ctx: ToolContext, path: string): Promise<string> {
  const result = await runCli(ctx.binary, ["validate", path, "--json"], {
    timeoutMs: QUICK_TIMEOUT_MS,
  });
  try {
    const report = JSON.parse(result.stdout) as {
      issues?: Array<{ severity: string; path: string; message: string }>;
    };
    const issues = report.issues ?? [];
    if (issues.length === 0) return "valid, no issues";
    return issues.map((i) => `${i.severity}: ${i.path} ${i.message}`).join("\n");
  } catch {
    return (result.stderr || result.stdout).trim() || "validation produced no output";
  }
}

/** Path resolution that keeps every tool consistent about relative paths. */
function pathIn(ctx: ToolContext, path: string): string {
  return resolve(ctx.workspace, path);
}

export function registerTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "opencut_schema",
    {
      title: "Get the document schema",
      description:
        "Return the JSON Schema for the OpenCut document format. Read this before " +
        "hand-writing a document so field names and defaults are exact.",
      inputSchema: {},
    },
    async () => text(await runCliOrThrow(ctx.binary, ["schema"], { timeoutMs: QUICK_TIMEOUT_MS })),
  );

  server.registerTool(
    "opencut_create_document",
    {
      title: "Create a document",
      description:
        "Write a new OpenCut document from a starter template. Use `empty` when " +
        "you intend to build the timeline yourself, `title` for a worked example.",
      inputSchema: {
        path: z.string().describe("Where to write the document, e.g. project.opencut.json"),
        template: z.enum(["empty", "title"]).default("empty"),
        name: z.string().optional().describe("Project name to set on the document"),
      },
    },
    async ({ path, template, name }) => {
      const target = pathIn(ctx, path);
      await runCliOrThrow(ctx.binary, ["init", target, "--template", template], {
        timeoutMs: QUICK_TIMEOUT_MS,
      });
      if (name) {
        const doc = readDocument(target);
        doc.name = name;
        writeDocument(target, doc);
      }
      return text(`Created ${target} from the ${template} template.\n\n${readFileSync(target, "utf8")}`);
    },
  );

  server.registerTool(
    "opencut_read_document",
    {
      title: "Read a document",
      description:
        "Return a document's JSON along with a summary of its duration, tracks and " +
        "assets, and any validation issues.",
      inputSchema: {
        path: z.string(),
        summary_only: z
          .boolean()
          .default(false)
          .describe("Skip the raw JSON and return only the summary. Useful for large timelines."),
      },
    },
    async ({ path, summary_only }) => {
      const target = pathIn(ctx, path);
      const info = await runCliOrThrow(ctx.binary, ["info", target], {
        timeoutMs: QUICK_TIMEOUT_MS,
      });
      const issues = await validationSummary(ctx, target);
      const head = `${info}\nvalidation: ${issues}`;
      return text(summary_only ? head : `${head}\n\n${readFileSync(target, "utf8")}`);
    },
  );

  server.registerTool(
    "opencut_edit_document",
    {
      title: "Edit a document",
      description:
        "Apply a batch of edits to a document and save it. The batch is atomic: if " +
        "any edit fails the file is left untouched. The saved document is validated " +
        "and the report is returned, so overlaps and dangling assets surface here " +
        "rather than at render time.",
      inputSchema: {
        path: z.string(),
        edits: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .describe(
            "Edit operations, applied in order. Each has an `op` field: set_canvas, " +
              "set_name, add_asset, remove_asset, add_track, remove_track, update_track, " +
              "add_clip, remove_clip, update_clip, move_clip. Call opencut_schema for " +
              "the shape of assets, tracks and clips.",
          ),
        dry_run: z
          .boolean()
          .default(false)
          .describe("Return the resulting document without writing it."),
      },
    },
    async ({ path, edits, dry_run }) => {
      const target = pathIn(ctx, path);
      let next: Document;
      try {
        next = applyEdits(readDocument(target), edits as unknown as Edit[]);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }

      if (dry_run) {
        return text(`Dry run, nothing written.\n\n${JSON.stringify(next, null, 2)}`);
      }

      writeDocument(target, next);
      const issues = await validationSummary(ctx, target);
      return text(
        `Applied ${edits.length} edit(s) to ${target}: ${describeEdits(edits as unknown as Edit[])}\n` +
          `validation: ${issues}`,
      );
    },
  );

  server.registerTool(
    "opencut_probe_media",
    {
      title: "Probe media",
      description:
        "Fill in real durations, dimensions and audio flags for a document's assets " +
        "using ffprobe. Run this after adding media: without it, clip lengths are " +
        "guesses and the renderer cannot warn about reading past the end of a file.",
      inputSchema: {
        path: z.string(),
        in_place: z.boolean().default(true).describe("Rewrite the document with the probed values."),
      },
    },
    async ({ path, in_place }) => {
      const target = pathIn(ctx, path);
      const args = in_place ? ["probe", target, "--in-place"] : ["probe", target];
      const output = await runCliOrThrow(ctx.binary, args, { timeoutMs: QUICK_TIMEOUT_MS });
      if (!in_place) return text(output);
      const info = await runCliOrThrow(ctx.binary, ["info", target], {
        timeoutMs: QUICK_TIMEOUT_MS,
      });
      return text(`Probed and updated ${target}.\n\n${info}`);
    },
  );

  server.registerTool(
    "opencut_validate",
    {
      title: "Validate a document",
      description:
        "Check a document for problems: dangling asset references, clips overlapping " +
        "on one track, dimensions H.264 cannot encode, clips reading past the end of " +
        "their source.",
      inputSchema: {
        path: z.string(),
        strict: z.boolean().default(false).describe("Treat warnings as failures."),
      },
    },
    async ({ path, strict }) => {
      const target = pathIn(ctx, path);
      const args = ["validate", target, "--json", ...(strict ? ["--strict"] : [])];
      const result = await runCli(ctx.binary, args, { timeoutMs: QUICK_TIMEOUT_MS });
      const body = result.stdout.trim() || result.stderr.trim();
      return result.code === 0 ? text(body) : failure(body);
    },
  );

  server.registerTool(
    "opencut_render",
    {
      title: "Render a document",
      description:
        "Render a document to a video or a still image using the headless browser " +
        "renderer. The output container is chosen from the file extension: .mp4, " +
        ".webm, .mov, .mkv for video, .png or .jpg for a single frame. Long renders " +
        "are normal; prefer a --range or a still while iterating.",
      inputSchema: {
        path: z.string().describe("Document to render"),
        output: z.string().describe("Output file path; the extension picks the format"),
        still: z
          .number()
          .optional()
          .describe("Render one frame at this timeline time, in seconds"),
        range_start: z.number().optional().describe("Start of a partial render, in seconds"),
        range_end: z.number().optional().describe("End of a partial render, in seconds"),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        fps: z.number().positive().optional(),
        crf: z.number().int().min(0).max(51).default(18).describe("Quality; lower is better"),
        preset: z.string().default("medium").describe("x264 preset"),
        no_audio: z.boolean().default(false),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(16)
          .default(2)
          .describe("Browser pages rendering in parallel"),
        dry_run: z.boolean().default(false).describe("Print the command instead of rendering"),
      },
    },
    async (args) => {
      const target = pathIn(ctx, args.path);
      const output = pathIn(ctx, args.output);

      const cmd = ["render", target, "-o", output, "--crf", String(args.crf), "--preset", args.preset];
      if (args.still !== undefined) cmd.push("--still", String(args.still));
      if (args.range_start !== undefined || args.range_end !== undefined) {
        if (args.range_start === undefined || args.range_end === undefined) {
          return failure("range_start and range_end must be given together");
        }
        cmd.push("--range", `${args.range_start}:${args.range_end}`);
      }
      if (args.width !== undefined) cmd.push("--width", String(args.width));
      if (args.height !== undefined) cmd.push("--height", String(args.height));
      if (args.fps !== undefined) cmd.push("--fps", String(args.fps));
      if (args.no_audio) cmd.push("--no-audio");
      cmd.push("--concurrency", String(args.concurrency));
      if (args.dry_run) cmd.push("--dry-run");

      const result = await runCli(ctx.binary, cmd, {
        // Renders resolve relative asset paths against the document, so run
        // from its directory.
        cwd: dirname(target),
        timeoutMs: RENDER_TIMEOUT_MS,
      });

      if (result.code !== 0) {
        return failure((result.stderr || result.stdout).trim() || "render failed");
      }
      const detail = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
      return text(`Rendered ${output}\n${detail}`);
    },
  );
}
