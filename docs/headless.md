# Headless rendering

OpenCut can render a project to a video file with no editor and no window. It
is the same compositing code the editor preview uses, driven from a script.

## How it works

```
  document.json
        │
        ▼
  opencut render            Rust: parse, validate, plan the frame range,
        │                   decide the codec, own the process tree
        ▼
  apps/headless             TypeScript: drive Chromium, capture frames,
        │                   feed ffmpeg, mix audio
        ├──► Chromium ──► packages/renderer ──► canvas ──► RGBA frames
        └──► ffmpeg ────► encoded video + audio ──► output file
```

Three deliberate choices are worth knowing about.

**Video goes through the browser, audio does not.** Frames need a canvas, so
they are drawn in Chromium. Audio needs nothing of the sort, so ffmpeg reads
the source files directly and mixes them with a filter graph. Routing audio
through the browser would cost quality and add a synchronisation problem for
no benefit.

**Frames are pushed, and the push blocks.** Each page `POST`s its raw RGBA
buffer to a loopback server and the response is withheld until ffmpeg has
accepted the bytes. Encoder backpressure therefore becomes browser
backpressure automatically, and a slow encoder can never build an unbounded
queue of decoded frames in memory.

**Pages pull work from a queue.** With `--concurrency N` there are N pages,
each taking the next frame index. Frames can finish out of order — a page that
has to seek a long way is slower than one that does not — so a sequencer
reorders them before they reach the encoder.

## Usage

```sh
cargo build --release -p opencut-cli
./target/release/opencut render project.json -o out.mp4
```

The output container is chosen from the extension: `.mp4`, `.mov`, `.mkv` and
`.webm` for video, `.png` and `.jpg` for a still.

| Flag | Meaning |
| --- | --- |
| `-o, --output <PATH>` | Output file. Required. |
| `--still <T>` | Render one frame at time `T` seconds. |
| `--range <START:END>` | Render only part of the timeline, in seconds. |
| `--width`, `--height` | Override the canvas size. Give one and the other is derived from the aspect ratio. |
| `--fps <N>` | Override the frame rate. |
| `--crf <N>` | Quality, 0–51. Lower is better; 18 is visually lossless. |
| `--preset <NAME>` | x264 preset. |
| `--no-audio` | Skip the audio graph entirely. |
| `--concurrency <N>` | Pages rendering in parallel. Default 1. |
| `--progress` | Emit NDJSON progress lines on stderr. |
| `--dry-run` | Print the renderer invocation and exit. |

While iterating, render a still or a short range first. A full render of a
long timeline is not a fast feedback loop.

```sh
opencut render project.json -o preview.png --still 4.2
opencut render project.json -o preview.mp4 --range 4:8 --width 480
```

## Progress output

`--progress` writes one JSON object per line to stderr — stdout is left clean
so it can be piped — which is easy to parse from a script or a job runner:

```json
{"type":"start","frames":300,"width":1920,"height":1080,"fps":30,"output":"out.mp4"}
{"type":"progress","frame":42,"total":300,"percent":14}
{"type":"done","output":"out.mp4","frames":300,"durationSeconds":10,"elapsedMs":8123,"failures":{}}
```

A `progress` line is emitted when the whole-number percentage changes, not once
per frame, so a long render does not drown the caller in output. `failures`
maps asset ids to the reason they could not be loaded: a render that could not
find one image still succeeds, and this is how you find out.

## Requirements

- **ffmpeg and ffprobe** on `PATH`, or pointed at by `OPENCUT_FFMPEG` and
  `OPENCUT_FFPROBE`.
- **Chromium**, installed once with `moon run headless:install-browser`
  (`bunx playwright install chromium`), or supplied via `OPENCUT_CHROMIUM`.

## Environment variables

Everything is discovered automatically inside a checkout. These matter when
running elsewhere.

| Variable | Purpose |
| --- | --- |
| `OPENCUT_BIN` | The `opencut` binary. Otherwise `target/release`, then `target/debug`, then `PATH`. |
| `OPENCUT_HEADLESS_BIN` | The renderer. A compiled binary, or a `.ts`/`.js` entry point run with bun or node. |
| `OPENCUT_FFMPEG` / `OPENCUT_FFPROBE` | Specific ffmpeg builds. |
| `OPENCUT_CHROMIUM` / `CHROME_PATH` | A specific Chromium instead of Playwright's download. |

## Notes on fidelity

Frame times are computed from a rational frame rate, so 30000/1001 stays exact
instead of drifting over a long timeline. Media clips are seeked by source
time, meaning a clip with `in: 0.5` shows the frame half a second into the file
at its own start, and trimming does not resample the source.

Seeking in headless Chromium needs one workaround: `requestVideoFrameCallback`
does not fire for a paused, non-composited video, so the renderer races it
against a short timer and takes whichever settles first. Without this every
seek would hang until the timeout.
