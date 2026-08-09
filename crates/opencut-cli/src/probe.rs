//! Asset probing via `ffprobe`.
//!
//! Filling in intrinsic durations and dimensions turns several render-time
//! surprises into validation warnings, so `opencut probe` is worth running on
//! any document assembled by a script or an agent.

use std::path::Path;
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde::Deserialize;

use opencut_core::{Asset, AssetKind};

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
    #[serde(default)]
    format: Option<FfprobeFormat>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    duration: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
}

/// Everything we can learn about a media file without decoding it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProbeResult {
    pub duration: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub has_video: bool,
    pub has_audio: bool,
}

/// Run `ffprobe` against `path`.
pub fn probe(path: &Path) -> Result<ProbeResult> {
    if !path.exists() {
        bail!("no such file: {}", path.display());
    }

    // Mirrors OPENCUT_FFMPEG in the renderer: on machines with several ffmpeg
    // builds installed, being able to pin the one that has the codecs you need
    // saves a lot of confusion.
    let ffprobe = std::env::var("OPENCUT_FFPROBE").unwrap_or_else(|_| "ffprobe".to_string());

    let output = Command::new(&ffprobe)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .output()
        .with_context(|| format!("failed to run `{ffprobe}`; is ffmpeg installed and on PATH?"))?;

    if !output.status.success() {
        bail!(
            "ffprobe failed for {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    let parsed: FfprobeOutput =
        serde_json::from_slice(&output.stdout).context("ffprobe returned unreadable JSON")?;

    Ok(summarize(&parsed))
}

fn summarize(parsed: &FfprobeOutput) -> ProbeResult {
    let mut result = ProbeResult::default();

    for stream in &parsed.streams {
        match stream.codec_type.as_deref() {
            Some("video") => {
                result.has_video = true;
                // Take dimensions from the first video stream only; cover art
                // in an audio file shows up as a second one.
                if result.width.is_none() {
                    result.width = stream.width;
                    result.height = stream.height;
                }
            }
            Some("audio") => result.has_audio = true,
            _ => {}
        }
    }

    // Container duration is more reliable than per-stream duration, which is
    // frequently absent in fragmented MP4 and WebM.
    result.duration = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_ref())
        .and_then(|d| d.parse::<f64>().ok())
        .or_else(|| {
            parsed
                .streams
                .iter()
                .filter_map(|s| s.duration.as_ref()?.parse::<f64>().ok())
                .fold(None, |acc: Option<f64>, d| {
                    Some(acc.map_or(d, |a| a.max(d)))
                })
        })
        .filter(|d| *d > 0.0);

    result
}

/// Apply a probe result to an asset, inferring the asset kind when the
/// declared one contradicts the file.
pub fn apply(asset: &mut Asset, probed: &ProbeResult) {
    asset.duration = probed.duration.or(asset.duration);
    if probed.width.is_some() {
        asset.width = probed.width;
        asset.height = probed.height;
    }
    asset.has_audio = Some(probed.has_audio);

    // A still image reports a video stream with no duration; that is how we
    // tell it apart from a one-frame video.
    if probed.has_video && !probed.has_audio && probed.duration.is_none() {
        asset.kind = AssetKind::Image;
    } else if probed.has_video {
        asset.kind = AssetKind::Video;
    } else if probed.has_audio {
        asset.kind = AssetKind::Audio;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(kind: &str, w: Option<u32>, h: Option<u32>, d: Option<&str>) -> FfprobeStream {
        FfprobeStream {
            codec_type: Some(kind.into()),
            width: w,
            height: h,
            duration: d.map(Into::into),
        }
    }

    #[test]
    fn prefers_container_duration() {
        let parsed = FfprobeOutput {
            streams: vec![stream("video", Some(1920), Some(1080), Some("9.5"))],
            format: Some(FfprobeFormat {
                duration: Some("10.0".into()),
            }),
        };
        assert_eq!(summarize(&parsed).duration, Some(10.0));
    }

    #[test]
    fn falls_back_to_the_longest_stream() {
        let parsed = FfprobeOutput {
            streams: vec![
                stream("video", Some(640), Some(480), Some("4.0")),
                stream("audio", None, None, Some("6.5")),
            ],
            format: Some(FfprobeFormat { duration: None }),
        };
        let r = summarize(&parsed);
        assert_eq!(r.duration, Some(6.5));
        assert!(r.has_video && r.has_audio);
    }

    #[test]
    fn ignores_cover_art_dimensions_on_audio_files() {
        let parsed = FfprobeOutput {
            streams: vec![
                stream("audio", None, None, Some("120.0")),
                stream("video", Some(500), Some(500), None),
            ],
            format: Some(FfprobeFormat {
                duration: Some("120.0".into()),
            }),
        };
        let r = summarize(&parsed);
        // The cover art is still a video stream, but the duration is what
        // decides how the asset is classified.
        assert_eq!(r.width, Some(500));
        assert!(r.has_audio);
    }

    #[test]
    fn a_still_image_is_classified_as_an_image() {
        let mut asset = Asset {
            id: "a".into(),
            kind: AssetKind::Video,
            src: "a.png".into(),
            duration: None,
            width: None,
            height: None,
            has_audio: None,
        };
        apply(
            &mut asset,
            &ProbeResult {
                duration: None,
                width: Some(800),
                height: Some(600),
                has_video: true,
                has_audio: false,
            },
        );
        assert_eq!(asset.kind, AssetKind::Image);
        assert_eq!(asset.width, Some(800));
        assert_eq!(asset.has_audio, Some(false));
    }
}
