# MCP server

`apps/mcp` exposes the document model and the headless renderer to AI agents
over the [Model Context Protocol](https://modelcontextprotocol.io). An agent
can create a project, arrange clips on a timeline, and render it, without ever
touching the editor.

## Setup

```sh
cargo build --release -p opencut-cli   # the server shells out to this
bun install --cwd apps/mcp
bunx playwright install chromium       # once per machine, for rendering
```

Register it with any MCP client. For Claude Desktop, in
`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "opencut": {
      "command": "bun",
      "args": ["run", "/path/to/opencut/apps/mcp/src/index.ts"],
      "env": {
        "OPENCUT_WORKSPACE": "/path/to/your/videos"
      }
    }
  }
}
```

`OPENCUT_WORKSPACE` is the directory relative document paths resolve against;
it defaults to the process working directory. The binary and the renderer are
found automatically inside a checkout — see [headless.md](./headless.md) for
the overrides.

The server checks the binary at startup and exits with an explanation rather
than failing on the first tool call. Diagnostics go to stderr, because stdout
carries the protocol.

## Tools

| Tool | Purpose |
| --- | --- |
| `opencut_schema` | The document JSON Schema. Also served as the resource `opencut://schema/document.json`. |
| `opencut_create_document` | Write a new document from the `empty` or `title` template. |
| `opencut_read_document` | The document plus a duration/track summary and its validation state. |
| `opencut_edit_document` | Apply a batch of edits and save. |
| `opencut_probe_media` | Fill in real durations and dimensions with ffprobe. |
| `opencut_validate` | Full validation report. |
| `opencut_render` | Render to video or a still image. |

### Edit operations

`opencut_edit_document` takes a list of operations applied in order. The batch
is atomic: if any operation fails, the file is left exactly as it was. This
matters because agents write plausible-looking batches that reference a clip
they never created, and half-applying one is worse than applying none.

| `op` | Fields |
| --- | --- |
| `set_canvas` | `canvas` — merged into the existing canvas |
| `set_name` | `name` |
| `add_asset` / `remove_asset` | `asset` / `id` |
| `add_track` / `remove_track` | `track` / `id` |
| `update_track` | `id`, `patch` |
| `add_clip` | `track`, `clip` |
| `update_clip` | `id`, `patch` — `transform` is merged, not replaced |
| `remove_clip` | `id` |
| `move_clip` | `id`, and `track` and/or `start` |

```json
{
  "path": "promo.json",
  "edits": [
    { "op": "set_canvas", "canvas": { "width": 1080, "height": 1920 } },
    { "op": "add_asset", "asset": { "id": "hero", "kind": "video", "src": "hero.mp4" } },
    { "op": "add_track", "track": { "id": "v1", "kind": "video" } },
    {
      "op": "add_clip",
      "track": "v1",
      "clip": {
        "id": "shot-1",
        "start": 0,
        "duration": 3,
        "fade_in": 0.4,
        "source": { "type": "media", "asset": "hero", "in": 1.5 }
      }
    }
  ]
}
```

Every save is validated and the report comes back in the response, so an
overlap or a dangling asset reference surfaces immediately rather than at
render time.

## Design

**The Rust core is the only authority on what is valid.** The server edits
JSON and then asks the binary whether the result is acceptable. No validation
rule is reimplemented in TypeScript, so an agent cannot talk the server into
producing something the renderer would reject, and the two can never disagree.

**Errors are returned, not thrown.** A failed tool call comes back with
`isError` set and the binary's own message as the text, which is what lets an
agent correct itself instead of stalling.

**Tool descriptions carry the workflow.** The server's instructions explain the
usual order — create, edit, probe, render a still to check framing, then render
in full — and each description says when to reach for that tool. An agent that
renders a 4K timeline to check whether a caption is centred has been failed by
its tooling, not by its judgement.

## Development

```sh
moon run mcp:test        # unit tests plus an end-to-end run over stdio
moon run mcp:typecheck
moon run mcp:dev         # builds the binary, then serves on stdio
```

The end-to-end test drives the server with the real MCP client SDK and renders
an actual frame, so it exercises the whole path rather than mocking it.
