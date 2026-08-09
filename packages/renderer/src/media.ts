/**
 * Loading and deterministic seeking of media elements.
 *
 * Real-time playback is useless for rendering: dropped frames become dropped
 * output frames. Everything here is instead pull-based — the renderer asks for
 * an exact timestamp and waits until the element genuinely holds that frame.
 */

import type { Asset } from "@opencut/schema";

/** Resolves an asset's `src` to a URL the page can actually load. */
export type AssetResolver = (asset: Asset) => string;

export interface LoadedImage {
  kind: "image";
  element: HTMLImageElement;
  width: number;
  height: number;
}

export interface LoadedVideo {
  kind: "video";
  element: HTMLVideoElement;
  width: number;
  height: number;
  duration: number;
}

export type LoadedMedia = LoadedImage | LoadedVideo;

export function mediaSize(media: LoadedMedia): { width: number; height: number } {
  return { width: media.width, height: media.height };
}

/**
 * How close a video's `currentTime` must land to the requested timestamp
 * before we accept the frame.
 *
 * Browsers snap seeks to the nearest keyframe-decodable frame, so an exact
 * match is not achievable; half a frame at 120fps is tight enough that the
 * wrong frame cannot satisfy it at ordinary rates.
 */
const SEEK_EPSILON = 1 / 240;

/** Give up on a single seek rather than hanging a whole render. */
const SEEK_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function loadImage(url: string): Promise<LoadedImage> {
  const element = new Image();
  element.crossOrigin = "anonymous";
  const done = new Promise<LoadedImage>((resolve, reject) => {
    element.onload = () =>
      resolve({
        kind: "image",
        element,
        width: element.naturalWidth,
        height: element.naturalHeight,
      });
    element.onerror = () => reject(new Error(`failed to load image ${url}`));
  });
  element.src = url;
  return withTimeout(done, LOAD_TIMEOUT_MS, `loading ${url}`);
}

/**
 * Load a video and hold it ready for frame-accurate seeking.
 *
 * `preload="auto"` plus muted autoplay-less loading is what lets the element
 * decode without ever entering playback.
 */
export function loadVideo(url: string): Promise<LoadedVideo> {
  const element = document.createElement("video");
  element.crossOrigin = "anonymous";
  element.preload = "auto";
  element.muted = true;
  element.playsInline = true;
  // Keep it out of layout but attached, since detached elements are throttled
  // aggressively in some engines.
  element.style.position = "absolute";
  element.style.opacity = "0";
  element.style.pointerEvents = "none";
  element.style.width = "1px";
  element.style.height = "1px";

  const done = new Promise<LoadedVideo>((resolve, reject) => {
    const onReady = () => {
      if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      cleanup();
      resolve({
        kind: "video",
        element,
        width: element.videoWidth,
        height: element.videoHeight,
        duration: Number.isFinite(element.duration) ? element.duration : 0,
      });
    };
    const onError = () => {
      cleanup();
      reject(new Error(`failed to load video ${url}`));
    };
    const cleanup = () => {
      element.removeEventListener("loadeddata", onReady);
      element.removeEventListener("canplay", onReady);
      element.removeEventListener("error", onError);
    };
    element.addEventListener("loadeddata", onReady);
    element.addEventListener("canplay", onReady);
    element.addEventListener("error", onError);
  });

  element.src = url;
  document.body.appendChild(element);
  element.load();
  return withTimeout(done, LOAD_TIMEOUT_MS, `loading ${url}`);
}

/**
 * Clamp a requested source time into a range the element can actually hold.
 *
 * Seeking exactly to `duration` lands past the last frame and leaves the
 * element in an undefined state, so the last frame is nudged back by an
 * epsilon. Negative times clamp to zero, which is what a clip whose in point
 * precedes the asset should show.
 */
export function clampSeekTime(time: number, duration: number): number {
  if (!Number.isFinite(time) || time < 0) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, time);
  return Math.min(time, Math.max(0, duration - SEEK_EPSILON));
}

/** True when the element already holds the requested frame. */
export function isAtTime(currentTime: number, target: number): boolean {
  return Math.abs(currentTime - target) <= SEEK_EPSILON;
}

/**
 * How long to wait for `requestVideoFrameCallback` after a seek has completed
 * before accepting the frame anyway.
 *
 * The callback only fires for frames the compositor actually presents. A
 * paused, offscreen video in a headless browser may never be composited, so
 * waiting on it unconditionally deadlocks the render. Past `seeked` the frame
 * is already decoded and `drawImage` will read it correctly; the callback is
 * an extra guarantee, not a prerequisite.
 */
const PRESENT_GRACE_MS = 50;

/**
 * Seek `video` to `time` and resolve only once the frame is decoded and
 * ready to draw.
 *
 * `seeked` means the frame is decoded, but on some engines the very first
 * `drawImage` after it can still pick up the previous frame.
 * `requestVideoFrameCallback` closes that gap when it is available and
 * actually fires — hence the short grace period rather than an open wait.
 */
export function seekVideo(video: HTMLVideoElement, time: number): Promise<void> {
  const target = clampSeekTime(time, video.duration);

  if (isAtTime(video.currentTime, target) && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    return Promise.resolve();
  }

  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onSeeked = () => {
      const rvfc = (
        video as HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: () => void) => number;
        }
      ).requestVideoFrameCallback;
      if (typeof rvfc === "function") {
        rvfc.call(video, finish);
        graceTimer = setTimeout(finish, PRESENT_GRACE_MS);
      } else {
        finish();
      }
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`seek to ${target}s failed`));
    };
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
  });

  video.currentTime = target;
  return withTimeout(done, SEEK_TIMEOUT_MS, `seeking to ${target}s`);
}

/** Load whichever element kind an asset needs. */
export async function loadAsset(asset: Asset, resolve: AssetResolver): Promise<LoadedMedia> {
  const url = resolve(asset);
  if (asset.kind === "image") return loadImage(url);
  return loadVideo(url);
}
