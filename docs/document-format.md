# Document format

An OpenCut project is a single JSON file. The Rust core in `crates/opencut-core`
defines it and generates the JSON Schema at
`packages/schema/schema/document.schema.json`; the TypeScript types in
`packages/schema/src` mirror it, guarded by a test that fails if the two drift
apart.

Get the schema at any time with:

```sh
opencut schema
```

## Shape

```json
{
  "version": 1,
  "name": "Promo",
  "canvas": { "width": 1920, "height": 1080, "fps": { "num": 30, "den": 1 } },
  "assets": [{ "id": "hero", "kind": "video", "src": "hero.mp4" }],
  "tracks": [
    {
      "id": "v1",
      "kind": "video",
      "clips": [
        {
          "id": "shot-1",
          "start": 0,
          "duration": 3,
          "source": { "type": "media", "asset": "hero", "in": 1.5 }
        }
      ]
    }
  ]
}
```

Times are seconds throughout. Unknown fields are rejected: a typo like `scale`
where the schema says `scale_x` is an error, not something silently ignored,
because a silently dropped transform is very hard to notice in a finished
video.

## Canvas

| Field | Default | Notes |
| --- | --- | --- |
| `width`, `height` | required | Pixels. |
| `fps` | `{ "num": 30, "den": 1 }` | A rational, so 30000/1001 stays exact rather than drifting. |
| `background` | black | What shows through where nothing is drawn. |

## Assets

An asset is a piece of media the timeline can point at. Several clips can
reference the same one.

| Field | Notes |
| --- | --- |
| `id` | Referenced by `source.asset`. |
| `kind` | `video`, `image` or `audio`. |
| `src` | Absolute path, path relative to the document, or an `http(s)` URL. |
| `duration`, `width`, `height`, `has_audio` | Filled in by `opencut probe`. |

Run `opencut probe project.json --in-place` after adding media. Without the
real duration, validation cannot tell you that a clip reads past the end of its
source, and the result is a frozen last frame instead of an error.

## Tracks

Tracks stack back to front: later tracks draw over earlier ones.

| Field | Default | Notes |
| --- | --- | --- |
| `id` | required | |
| `kind` | required | `video` or `audio`. |
| `name` | — | For the editor. |
| `clips` | `[]` | |
| `enabled` | `true` | `false` excludes the track from the render entirely. |
| `hidden` | `false` | Excluded from the picture, but its audio still plays. |
| `muted` | `false` | Excluded from the mix, but it still draws. |
| `volume` | `1.0` | Multiplied with each clip's own volume. |

Clips on one track may not overlap in time. Overlapping is the usual way to
express a composite, so put the second clip on its own track.

## Clips

| Field | Default | Notes |
| --- | --- | --- |
| `id` | required | Unique across the whole document. |
| `start` | required | Position on the timeline, in seconds. |
| `duration` | required | Length on the timeline, in seconds. |
| `source` | required | See below. |
| `transform` | identity | `x`, `y`, `scale_x`, `scale_y`, `rotation`. |
| `fit` | `contain` | `contain`, `cover`, `fill`, `none`. |
| `opacity` | `1.0` | |
| `fade_in`, `fade_out` | `0` | Seconds, on the picture. |
| `volume` | `1.0` | |
| `audio_fade_in`, `audio_fade_out` | `0` | Seconds, on the sound. |
| `effects` | `[]` | See below. |

### Transform

`x` and `y` are fractions of canvas width and height, measured from the centre,
so `x: 0.25` is a quarter of the way right of centre. Being resolution
independent means the same document renders correctly at 1080p and at 4K, and
that a `--width` override does not move anything.

`rotation` is degrees, clockwise, about the clip's own centre.

### Sources

**`media`** — a slice of an asset.

| Field | Default | Notes |
| --- | --- | --- |
| `asset` | required | |
| `in` | `0` | Offset into the source where playback begins. |
| `speed` | `1.0` | `2.0` plays twice as fast. |

Trimming is by source time, so a clip with `in: 1.5` shows the frame 1.5s into
the file at its own start. The source is never resampled to fit.

**`text`** — rendered text. `content` is required; `font_size`, `font_weight`,
`font_family`, `color` and `align` (`left`, `center`, `right`) are optional.

**`solid`** — a flat `color` fill.

### Effects

Each effect is `{ "type": ..., ... }` and maps onto a canvas filter, which is
why the set is small and CSS-shaped.

| Type | Field | Notes |
| --- | --- | --- |
| `blur` | `radius` | Pixels. |
| `brightness` | `amount` | `1.0` is unchanged. |
| `contrast` | `amount` | `1.0` is unchanged. |
| `saturate` | `amount` | `1.0` is unchanged, `0.0` is greyscale. |
| `grayscale` | `amount` | `0.0`–`1.0`. |

## Colours

`{ "r": 255, "g": 128, "b": 0, "a": 1.0 }` — channels are 0–255 integers,
alpha is 0.0–1.0.

## Validation

```sh
opencut validate project.json          # human readable
opencut validate project.json --json   # machine readable
opencut validate project.json --strict # warnings fail too
```

Errors cover things that would break a render: a clip pointing at an asset that
does not exist, clips overlapping on one track, negative or zero durations,
duplicate ids, a text or solid clip on an audio track, and a document with no
length.

Warnings cover things that usually mean a mistake but still render: odd pixel
dimensions, which H.264 cannot encode without padding; a clip reading past the
end of its source, where the tail freezes on the last frame; a fade in and a
fade out that overlap, so the clip never reaches full opacity; an audio asset
sitting on a video track, which is heard but draws nothing.

`opencut info project.json` prints a quick summary — duration, resolution,
track and clip counts — which is faster than reading the JSON.
