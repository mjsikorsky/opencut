/**
 * Thin wrapper around the `opencut` binary.
 *
 * Every rule about what a valid document is lives in the Rust core. The MCP
 * server deliberately re-implements none of it: it edits JSON and then asks
 * the binary whether the result is acceptable. That way an agent can never
 * talk the server into producing something the renderer would reject.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Locate the `opencut` binary.
 *
 * An explicit override wins, then a release build, then a debug build, then
 * whatever is on PATH. Preferring release over debug matters because a debug
 * render is slow enough to look like a hang.
 */
export function findBinary(env: NodeJS.ProcessEnv = process.env, from?: string): string {
  const override = env.OPENCUT_BIN;
  if (override) {
    if (!isExecutable(override)) {
      throw new Error(`OPENCUT_BIN points at ${override}, which is not an executable file`);
    }
    return override;
  }

  let dir = from ?? repoRootGuess();
  for (;;) {
    for (const profile of ["release", "debug"]) {
      const candidate = join(dir, "target", profile, "opencut");
      if (isExecutable(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Falling back to PATH lets an installed binary work outside the repo.
  return "opencut";
}

function repoRootGuess(): string {
  // This file lives at apps/mcp/src/, so the repo root is three levels up.
  return resolve(new URL("../../..", import.meta.url).pathname);
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the headless renderer entry point.
 *
 * The Rust binary can find this itself by walking up from the working
 * directory, but the MCP server runs renders from wherever the document
 * lives — often a scratch directory nowhere near the repo. Since this file
 * sits next to the renderer in the same checkout, resolving it here and
 * passing it down is far more reliable than hoping the walk-up succeeds.
 */
export function findHeadlessEntry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.OPENCUT_HEADLESS_BIN) return env.OPENCUT_HEADLESS_BIN;
  // This file lives at apps/mcp/src/, so the renderer is a sibling app.
  const sibling = resolve(new URL("../../headless/src/cli.ts", import.meta.url).pathname);
  return existsSync(sibling) ? sibling : undefined;
}

/** Run the binary and capture its output. Never throws on a non-zero exit. */
export function runCli(
  binary: string,
  args: string[],
  options: { stdin?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<CliResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`\`${binary} ${args[0]}\` timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }

    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });

    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(
        new Error(
          `could not run \`${binary}\`: ${error.message}. ` +
            "Build it with `cargo build --release -p opencut-cli`, or set OPENCUT_BIN.",
        ),
      );
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolveRun({ code: code ?? -1, stdout, stderr });
    });

    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

/** Run and throw with the binary's own message when it fails. */
export async function runCliOrThrow(
  binary: string,
  args: string[],
  options: { stdin?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  const result = await runCli(binary, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(detail || `\`opencut ${args[0]}\` failed with exit code ${result.code}`);
  }
  return result.stdout;
}
