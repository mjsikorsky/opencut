<table width="100%">
  <tr>
    <td align="left" width="120">
      <img src="https://assets.opencut.app/branding/symbol.svg" alt="OpenCut Logo" width="100" />
    </td>
    <td align="right">
      <h1>OpenCut</h1>
      <h3 style="margin-top: -10px;">A free and open source video editor for web, desktop, and mobile.</h3>
    </td>
  </tr>
</table>

[![Discord](https://img.shields.io/discord/1386309140057690133?label=Discord&logo=discord&logoColor=fff&color=5865F2&style=flat)](https://discord.gg/zmR9N35cjK)
[![X](https://img.shields.io/badge/follow-%40opencutapp-000?logo=x&logoColor=fff&style=flat)](https://x.com/opencutapp)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat)](LICENSE)

## Status

**OpenCut is being rewritten from the ground up.** What's coming:

- An Editor API
- First-class third party plugins (made possible by a plugin-first architecture)
- Desktop, mobile, and browser from one codebase (Rust core)
- ✅ MCP server (for AI agents) — [docs](docs/mcp.md)
- ✅ Headless mode (automation, batch rendering) — [docs](docs/headless.md)
- A scripting tab directly in the editor

You can still find the previous version at [opencut-app/opencut-classic](https://github.com/opencut-app/opencut-classic), which is the one to reach for today. [opencut.app](https://opencut.app) still runs the classic version. The rewrite will live at [new.opencut.app](https://new.opencut.app) until it's ready to take over.

## Development

Install [proto](https://moonrepo.dev/proto) if you haven't already:

**Linux, macOS, WSL:**

```sh
bash <(curl -fsSL https://moonrepo.dev/install/proto.sh)
```

**Windows (PowerShell):**

```powershell
irm https://moonrepo.dev/install/proto.ps1 | iex
```

If shims fail to run, allow local scripts for your user:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

From the repo root:

```sh
proto use    # installs the tools pinned in .prototools
```

```sh
moon run web:dev       # localhost:5173
moon run api:dev       # localhost:8787
moon run desktop:dev   # see apps/desktop/README.md
```

## Headless rendering and MCP

A project is a single JSON file. The Rust core owns the format and the
validation rules; a headless renderer turns it into video with no editor and no
window; an MCP server puts both in reach of an AI agent.

```sh
cargo build --release -p opencut-cli

./target/release/opencut init promo.json --template title
./target/release/opencut render promo.json -o promo.mp4
```

Rendering needs ffmpeg on `PATH` and Chromium, installed once with
`moon run headless:install-browser`.

- [docs/document-format.md](docs/document-format.md) — the project file
- [docs/headless.md](docs/headless.md) — rendering from the command line
- [docs/mcp.md](docs/mcp.md) — the MCP server and its tools

| Package | What it is |
| --- | --- |
| `crates/opencut-core` | The document model, validation, and the generated JSON Schema. |
| `crates/opencut-cli` | The `opencut` binary: `init`, `info`, `validate`, `probe`, `schema`, `render`. |
| `packages/schema` | TypeScript types mirroring the Rust model, with a drift-guard test. |
| `packages/renderer` | Framework-agnostic canvas compositor, shared by the editor preview and the headless renderer. |
| `apps/headless` | Drives Chromium and ffmpeg to produce the file. |
| `apps/mcp` | An MCP server over the whole thing. |

## Contributing

We're not set up to take outside contributions yet while the architecture is being designed. If you want to follow along, ask questions, or just hang out, [join the Discord](https://discord.gg/zmR9N35cjK) or [open an issue](https://github.com/opencut-app/opencut/issues).

## Sponsors

OpenCut is supported by companies that believe in open source creator tools.

- [**fal.ai**](https://fal.ai?utm_source=github-opencut&utm_campaign=oss): Generative image, video, and audio models all in one place.

Want your logo here? Reach out at [sponsor@opencut.app](mailto:sponsor@opencut.app).

## License

[MIT](LICENSE)
