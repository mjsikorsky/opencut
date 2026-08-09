#!/usr/bin/env bun
/**
 * OpenCut MCP server.
 *
 * Speaks MCP over stdio, which is what every desktop MCP client expects. Note
 * that stdout belongs to the protocol: anything this process prints there
 * would be parsed as a JSON-RPC frame and corrupt the session, so all
 * diagnostics go to stderr.
 */

import { resolve } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { findBinary, findHeadlessEntry, runCli } from "./cli.ts";
import { registerTools } from "./tools.ts";

const VERSION = "0.1.0";

export function createServer(binary: string, workspace: string): McpServer {
  const server = new McpServer(
    { name: "opencut", version: VERSION },
    {
      instructions:
        "Tools for building and rendering OpenCut video documents.\n\n" +
        "A typical flow: opencut_create_document, then opencut_edit_document to add " +
        "assets and clips, then opencut_probe_media so durations are real, then " +
        "opencut_render with a `still` to check the framing before rendering the " +
        "whole timeline. Call opencut_schema first if you are unsure of a field name.\n\n" +
        "Times are seconds and transforms are normalised: x and y are fractions of " +
        "canvas width and height from the centre, so x = 0.25 is a quarter of the " +
        "way right of centre at any resolution.",
    },
  );

  registerTools(server, { binary, workspace });

  // The schema is more useful as a resource than as a tool call for clients
  // that can attach resources to context directly.
  server.registerResource(
    "document-schema",
    "opencut://schema/document.json",
    {
      title: "OpenCut document JSON Schema",
      description: "Authoritative schema for the document format, generated from the Rust core.",
      mimeType: "application/json",
    },
    async (uri) => {
      const result = await runCli(binary, ["schema"], { timeoutMs: 30_000 });
      if (result.code !== 0) throw new Error(result.stderr.trim() || "could not read the schema");
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: result.stdout }],
      };
    },
  );

  return server;
}

async function main(): Promise<void> {
  const workspace = resolve(process.env.OPENCUT_WORKSPACE ?? process.cwd());
  const binary = findBinary();

  // Renders run from the document's directory, which is usually nowhere near
  // the checkout, so pin the renderer entry point for every child process.
  const headless = findHeadlessEntry();
  if (headless) process.env.OPENCUT_HEADLESS_BIN = headless;

  // Fail at startup with a clear message rather than on the first tool call.
  const probe = await runCli(binary, ["--version"], { timeoutMs: 15_000 });
  if (probe.code !== 0) {
    process.stderr.write(
      `opencut-mcp: \`${binary} --version\` failed. ` +
        "Build the CLI with `cargo build --release -p opencut-cli`, or set OPENCUT_BIN.\n",
    );
    process.exit(1);
  }

  process.stderr.write(
    `opencut-mcp ${VERSION} using ${binary} (${probe.stdout.trim()}), workspace ${workspace}\n`,
  );

  const server = createServer(binary, workspace);
  await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`opencut-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

export { findBinary };
