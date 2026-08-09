/**
 * Builds the ffmpeg audio graph for a document.
 *
 * Audio never goes through the browser. Chromium cannot render audio faster
 * than real time, so a ten minute timeline would take ten minutes of silence
 * to capture. ffmpeg mixes the same source files directly instead, which is
 * both exact and effectively instant.
 *
 * Everything in this module is pure so the graph can be asserted in tests
 * rather than debugged by listening to output files.
 */

import type { ResolvedDocument } from "@opencut/schema";

/** Working sample format for the mix. */
export const SAMPLE_RATE = 48_000;
export const CHANNEL_LAYOUT = "stereo";

export interface AudioWindow {
  /** Timeline time the render starts at. */
  start: number;
  /** Timeline time the render ends at. */
  end: number;
}

export interface AudioGraph {
  /** ffmpeg `-i` arguments, in input order. */
  inputArgs: string[];
  /** The `-filter_complex` value. */
  filterComplex: string;
  /** Label to map as the audio output, or null when there is no audio. */
  outputLabel: string | null;
}

interface AudioSegment {
  /** Path or URL passed to ffmpeg. */
  src: string;
  /** Offset into the source file, in seconds. */
  sourceIn: number;
  /** How much of the source to read, in seconds (already speed-adjusted). */
  sourceDuration: number;
  /** Where it lands in the output, in seconds, relative to the window start. */
  outputStart: number;
  /** Length in the output, in seconds. */
  outputDuration: number;
  /** Linear gain, track volume already folded in. */
  volume: number;
  fadeIn: number;
  fadeOut: number;
  speed: number;
}

/**
 * Collect every audible segment.
 *
 * Track kind does not decide audibility — a video clip carries its own sound,
 * exactly as it would in any other editor. `muted`, `enabled` and a zero
 * volume are what silence a track.
 */
export function collectSegments(
  doc: ResolvedDocument,
  window: AudioWindow,
  resolveSrc: (assetId: string) => string | null,
): AudioSegment[] {
  const segments: AudioSegment[] = [];

  for (const track of doc.tracks) {
    if (!track.enabled || track.muted || track.volume <= 0) continue;

    for (const clip of track.clips) {
      const source = clip.source;
      if (source.type !== "media") continue;
      if (clip.volume <= 0) continue;

      const asset = doc.assets.find((a) => a.id === source.asset);
      if (!asset) continue;
      // `has_audio` is only known after probing; an unprobed asset is given
      // the benefit of the doubt, and ffmpeg simply finds no stream to map.
      if (asset.has_audio === false) continue;
      if (asset.kind === "image") continue;

      const src = resolveSrc(asset.id);
      if (!src) continue;

      const clipStart = clip.start;
      const clipEnd = clip.start + clip.duration;
      // Clip the segment to the render window so a partial render does not
      // carry audio from outside it.
      const visibleStart = Math.max(clipStart, window.start);
      const visibleEnd = Math.min(clipEnd, window.end);
      if (visibleEnd - visibleStart <= 1e-6) continue;

      const speed = source.speed ?? 1;
      const inPoint = source.in ?? 0;
      // How far into the clip the window begins, mapped into the source.
      const skew = visibleStart - clipStart;
      const outputDuration = visibleEnd - visibleStart;

      segments.push({
        src,
        sourceIn: inPoint + skew * speed,
        sourceDuration: outputDuration * speed,
        outputStart: visibleStart - window.start,
        outputDuration,
        volume: clip.volume * track.volume,
        // Fades are authored against the whole clip; when the window cuts into
        // a fade, shift it so the shape stays continuous.
        fadeIn: Math.max(0, clip.audio_fade_in - skew),
        fadeOut: Math.max(0, clip.audio_fade_out - Math.max(0, clipEnd - visibleEnd)),
        speed,
      });
    }
  }

  return segments;
}

/**
 * Express a playback rate as a chain of `atempo` filters.
 *
 * `atempo` only accepts 0.5–100 per instance, so anything outside that has to
 * be decomposed or extreme speeds silently fail.
 */
export function atempoChain(speed: number): string[] {
  if (!Number.isFinite(speed) || speed <= 0) return [];
  if (Math.abs(speed - 1) < 1e-9) return [];

  const steps: number[] = [];
  let remaining = speed;
  while (remaining > 100) {
    steps.push(100);
    remaining /= 100;
  }
  while (remaining < 0.5) {
    steps.push(0.5);
    remaining /= 0.5;
  }
  if (Math.abs(remaining - 1) > 1e-9) steps.push(remaining);
  return steps.map((s) => `atempo=${round(s)}`);
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Escape a value used inside an ffmpeg filter graph. */
export function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/**
 * Build the full audio graph.
 *
 * A silent base of exactly the output length is always mixed in. Without it,
 * `amix` would end at the last segment and a timeline that ends on silence
 * would produce audio shorter than its video.
 */
export function buildAudioGraph(
  doc: ResolvedDocument,
  window: AudioWindow,
  resolveSrc: (assetId: string) => string | null,
  /**
   * Index of the first audio input in the final ffmpeg command.
   *
   * The renderer feeds raw video in on input 0, so audio files start at 1.
   * Getting this wrong makes ffmpeg look for an audio stream in the raw frame
   * pipe and fail with a stream-mapping error rather than anything obvious.
   */
  inputOffset = 0,
): AudioGraph {
  const segments = collectSegments(doc, window, resolveSrc);
  const outputDuration = window.end - window.start;

  if (segments.length === 0 || outputDuration <= 0) {
    return { inputArgs: [], filterComplex: "", outputLabel: null };
  }

  const inputArgs: string[] = [];
  const chains: string[] = [];
  const labels: string[] = [];

  segments.forEach((segment, i) => {
    // Seeking before -i is the fast path; ffmpeg jumps to the nearest
    // keyframe and decodes forward rather than decoding from zero.
    inputArgs.push("-ss", segment.sourceIn.toFixed(6), "-i", segment.src);

    const label = `a${i}`;
    const steps: string[] = [
      `aresample=${SAMPLE_RATE}`,
      `aformat=sample_fmts=fltp:channel_layouts=${CHANNEL_LAYOUT}`,
      `atrim=duration=${segment.sourceDuration.toFixed(6)}`,
      "asetpts=PTS-STARTPTS",
      ...atempoChain(segment.speed),
    ];

    if (Math.abs(segment.volume - 1) > 1e-9) {
      steps.push(`volume=${round(segment.volume)}`);
    }
    if (segment.fadeIn > 0) {
      steps.push(`afade=t=in:st=0:d=${segment.fadeIn.toFixed(6)}`);
    }
    if (segment.fadeOut > 0) {
      const fadeStart = Math.max(0, segment.outputDuration - segment.fadeOut);
      steps.push(`afade=t=out:st=${fadeStart.toFixed(6)}:d=${segment.fadeOut.toFixed(6)}`);
    }
    if (segment.outputStart > 1e-6) {
      const ms = Math.round(segment.outputStart * 1000);
      // `all=1` applies the delay to every channel; without it only the first
      // channel shifts and the segment arrives smeared across the stereo field.
      steps.push(`adelay=${ms}:all=1`);
    }

    chains.push(`[${i + inputOffset}:a]${steps.join(",")}[${label}]`);
    labels.push(label);
  });

  const baseLabel = "abase";
  chains.unshift(
    `anullsrc=r=${SAMPLE_RATE}:cl=${CHANNEL_LAYOUT},atrim=duration=${outputDuration.toFixed(
      6,
    )}[${baseLabel}]`,
  );

  const mixInputs = [baseLabel, ...labels].map((l) => `[${l}]`).join("");
  chains.push(
    // `normalize=0` keeps clips at their authored level; the default would
    // duck everything by the number of inputs.
    `${mixInputs}amix=inputs=${labels.length + 1}:normalize=0:dropout_transition=0,` +
      `atrim=duration=${outputDuration.toFixed(6)},asetpts=PTS-STARTPTS[aout]`,
  );

  return {
    inputArgs,
    filterComplex: chains.join(";"),
    outputLabel: "aout",
  };
}
