//! Semantic validation.
//!
//! JSON Schema catches shape errors; this catches the ones that only make
//! sense with the whole document in view — dangling asset references, clips
//! that overlap on the same track, nonsense frame rates. The headless renderer
//! runs this before it launches a browser, because a 20-minute render that
//! fails on frame 3 is the worst possible failure mode.

use std::collections::HashSet;
use std::fmt;

use crate::document::{Clip, ClipSource, Document, Track, TrackKind};

/// How badly wrong something is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    /// Renderable, but probably not what the author meant.
    Warning,
    /// Cannot be rendered.
    Error,
}

impl fmt::Display for Severity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Severity::Warning => write!(f, "warning"),
            Severity::Error => write!(f, "error"),
        }
    }
}

/// A single validation finding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue {
    pub severity: Severity,
    /// Dotted path to the offending node, e.g. `tracks[1].clips[3].duration`.
    pub path: String,
    pub message: String,
}

impl Issue {
    fn error(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            severity: Severity::Error,
            path: path.into(),
            message: message.into(),
        }
    }

    fn warning(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            severity: Severity::Warning,
            path: path.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for Issue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}: {}", self.severity, self.path, self.message)
    }
}

/// The outcome of validating a document.
#[derive(Debug, Clone, Default)]
pub struct Report {
    pub issues: Vec<Issue>,
}

impl Report {
    pub fn errors(&self) -> impl Iterator<Item = &Issue> {
        self.issues.iter().filter(|i| i.severity == Severity::Error)
    }

    pub fn warnings(&self) -> impl Iterator<Item = &Issue> {
        self.issues
            .iter()
            .filter(|i| i.severity == Severity::Warning)
    }

    /// True when nothing blocks rendering. Warnings are allowed.
    pub fn is_renderable(&self) -> bool {
        self.errors().next().is_none()
    }
}

/// Validate a document, returning every issue found rather than stopping at
/// the first. Authors fixing a generated timeline want the whole list.
pub fn validate(doc: &Document) -> Report {
    let mut issues = Vec::new();

    if doc.version == 0 {
        issues.push(Issue::error("version", "version must be at least 1"));
    }
    if doc.version > crate::document::SCHEMA_VERSION {
        issues.push(Issue::warning(
            "version",
            format!(
                "document version {} is newer than this build understands ({}); \
                 unknown fields will be ignored",
                doc.version,
                crate::document::SCHEMA_VERSION
            ),
        ));
    }

    validate_canvas(doc, &mut issues);
    let asset_ids = validate_assets(doc, &mut issues);
    validate_tracks(doc, &asset_ids, &mut issues);

    if let Some(d) = doc.duration
        && d < 0.0
    {
        issues.push(Issue::error("duration", "duration cannot be negative"));
    }
    if doc.effective_duration() <= 0.0 {
        issues.push(Issue::error(
            "duration",
            "document has zero length; add a clip or set an explicit duration",
        ));
    }

    Report { issues }
}

fn validate_canvas(doc: &Document, issues: &mut Vec<Issue>) {
    let c = &doc.canvas;
    if c.width == 0 || c.height == 0 {
        issues.push(Issue::error(
            "canvas",
            "width and height must both be greater than zero",
        ));
    }
    // H.264 requires even dimensions; warn rather than fail so other encoders
    // still work.
    if !c.width.is_multiple_of(2) || !c.height.is_multiple_of(2) {
        issues.push(Issue::warning(
            "canvas",
            format!(
                "{}x{} has an odd dimension, which H.264 cannot encode without padding",
                c.width, c.height
            ),
        ));
    }
    if !c.fps.is_valid() {
        issues.push(Issue::error(
            "canvas.fps",
            "frame rate numerator and denominator must both be greater than zero",
        ));
    } else if c.fps.as_f64() > 240.0 {
        issues.push(Issue::warning(
            "canvas.fps",
            format!("{} fps is unusually high", c.fps.as_f64()),
        ));
    }
}

fn validate_assets(doc: &Document, issues: &mut Vec<Issue>) -> HashSet<String> {
    let mut ids = HashSet::new();
    for (i, asset) in doc.assets.iter().enumerate() {
        let path = format!("assets[{i}]");
        if asset.id.is_empty() {
            issues.push(Issue::error(&path, "asset id cannot be empty"));
        }
        if !ids.insert(asset.id.clone()) {
            issues.push(Issue::error(
                &path,
                format!("duplicate asset id `{}`", asset.id),
            ));
        }
        if asset.src.trim().is_empty() {
            issues.push(Issue::error(
                format!("{path}.src"),
                "asset src cannot be empty",
            ));
        }
        if let Some(d) = asset.duration
            && d <= 0.0
        {
            issues.push(Issue::warning(
                format!("{path}.duration"),
                "probed duration should be positive",
            ));
        }
    }
    ids
}

fn validate_tracks(doc: &Document, asset_ids: &HashSet<String>, issues: &mut Vec<Issue>) {
    let mut track_ids = HashSet::new();
    let mut clip_ids = HashSet::new();

    for (ti, track) in doc.tracks.iter().enumerate() {
        let tpath = format!("tracks[{ti}]");
        if !track_ids.insert(track.id.clone()) {
            issues.push(Issue::error(
                &tpath,
                format!("duplicate track id `{}`", track.id),
            ));
        }
        if track.volume < 0.0 {
            issues.push(Issue::error(
                format!("{tpath}.volume"),
                "volume cannot be negative",
            ));
        }

        for (ci, clip) in track.clips.iter().enumerate() {
            let cpath = format!("{tpath}.clips[{ci}]");
            if !clip_ids.insert(clip.id.clone()) {
                issues.push(Issue::error(
                    &cpath,
                    format!("duplicate clip id `{}`", clip.id),
                ));
            }
            validate_clip(doc, track, clip, &cpath, asset_ids, issues);
        }

        validate_no_overlap(track, &tpath, issues);
    }
}

fn validate_clip(
    doc: &Document,
    track: &Track,
    clip: &Clip,
    path: &str,
    asset_ids: &HashSet<String>,
    issues: &mut Vec<Issue>,
) {
    if clip.start < 0.0 {
        issues.push(Issue::error(
            format!("{path}.start"),
            "clip cannot start before zero",
        ));
    }
    if clip.duration <= 0.0 {
        issues.push(Issue::error(
            format!("{path}.duration"),
            "clip duration must be greater than zero",
        ));
    }
    if !(0.0..=1.0).contains(&clip.opacity) {
        issues.push(Issue::error(
            format!("{path}.opacity"),
            "opacity must be between 0 and 1",
        ));
    }
    if clip.fade_in + clip.fade_out > clip.duration {
        issues.push(Issue::warning(
            path,
            "fade in and fade out overlap; the clip never reaches full opacity",
        ));
    }

    match &clip.source {
        ClipSource::Media {
            asset,
            in_point,
            speed,
        } => {
            if !asset_ids.contains(asset) {
                issues.push(Issue::error(
                    format!("{path}.source.asset"),
                    format!("clip references unknown asset `{asset}`"),
                ));
            }
            if *speed <= 0.0 {
                issues.push(Issue::error(
                    format!("{path}.source.speed"),
                    "speed must be greater than zero",
                ));
            }
            if *in_point < 0.0 {
                issues.push(Issue::error(
                    format!("{path}.source.in"),
                    "in point cannot be negative",
                ));
            }
            // If we know how long the source is, catch reads past the end now
            // rather than as a frozen last frame in the output.
            if let Some(a) = doc.asset(asset) {
                if let Some(src_dur) = a.duration {
                    let needed = in_point + clip.duration * speed.max(0.0);
                    if *speed > 0.0 && needed > src_dur + 1e-6 {
                        issues.push(Issue::warning(
                            path,
                            format!(
                                "clip reads to {needed:.3}s of `{asset}` but the asset is only \
                                 {src_dur:.3}s long; the tail will freeze on the last frame"
                            ),
                        ));
                    }
                }
                match (track.kind, a.kind) {
                    (TrackKind::Video, crate::document::AssetKind::Audio) => {
                        // Audio still mixes in — tracks gate audibility, not
                        // clip kind — but it contributes no picture, which is
                        // usually a sign the clip is on the wrong track.
                        issues.push(Issue::warning(
                            path,
                            format!(
                                "audio asset `{asset}` sits on a video track; it will be heard \
                                 but draws nothing"
                            ),
                        ));
                    }
                    (TrackKind::Audio, crate::document::AssetKind::Image) => {
                        issues.push(Issue::error(
                            path,
                            format!("image asset `{asset}` cannot be placed on an audio track"),
                        ));
                    }
                    _ => {}
                }
            }
        }
        ClipSource::Text {
            content, font_size, ..
        } => {
            if track.kind == TrackKind::Audio {
                issues.push(Issue::error(
                    path,
                    "text clips cannot be placed on an audio track",
                ));
            }
            if content.is_empty() {
                issues.push(Issue::warning(path, "text clip has empty content"));
            }
            if *font_size <= 0.0 {
                issues.push(Issue::error(
                    format!("{path}.source.font_size"),
                    "font size must be greater than zero",
                ));
            }
        }
        ClipSource::Solid { .. } => {
            if track.kind == TrackKind::Audio {
                issues.push(Issue::error(
                    path,
                    "solid clips cannot be placed on an audio track",
                ));
            }
        }
    }
}

/// A track is a single lane, so two clips cannot occupy the same instant on
/// it. Overlaps almost always mean a generator got its arithmetic wrong.
fn validate_no_overlap(track: &Track, tpath: &str, issues: &mut Vec<Issue>) {
    let mut ordered: Vec<(usize, &Clip)> = track.clips.iter().enumerate().collect();
    ordered.sort_by(|a, b| {
        a.1.start
            .partial_cmp(&b.1.start)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    for pair in ordered.windows(2) {
        let (ai, a) = pair[0];
        let (bi, b) = pair[1];
        if a.range().overlaps(b.range()) {
            issues.push(Issue::error(
                format!("{tpath}.clips[{bi}]"),
                format!(
                    "clip `{}` ({:.3}s–{:.3}s) overlaps clip `{}` ({:.3}s–{:.3}s) on the same track; \
                     move one to another track or trim it",
                    b.id,
                    b.start,
                    b.end(),
                    a.id,
                    a.start,
                    a.end(),
                ),
            ));
            let _ = ai;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::*;

    fn solid(id: &str, start: f64, duration: f64) -> Clip {
        Clip {
            id: id.into(),
            start,
            duration,
            source: ClipSource::Solid {
                color: Color::WHITE,
            },
            transform: Transform::default(),
            fit: Fit::default(),
            opacity: 1.0,
            fade_in: 0.0,
            fade_out: 0.0,
            volume: 1.0,
            audio_fade_in: 0.0,
            audio_fade_out: 0.0,
            effects: vec![],
        }
    }

    fn track(kind: TrackKind, clips: Vec<Clip>) -> Track {
        Track {
            id: "t1".into(),
            name: None,
            kind,
            clips,
            hidden: false,
            muted: false,
            volume: 1.0,
            enabled: true,
        }
    }

    #[test]
    fn a_minimal_document_is_renderable() {
        let doc = Document {
            tracks: vec![track(TrackKind::Video, vec![solid("a", 0.0, 1.0)])],
            ..Default::default()
        };
        let report = validate(&doc);
        assert!(report.is_renderable(), "{:?}", report.issues);
    }

    #[test]
    fn empty_document_is_rejected() {
        let report = validate(&Document::default());
        assert!(!report.is_renderable());
        assert!(report.errors().any(|i| i.path == "duration"));
    }

    #[test]
    fn dangling_asset_reference_is_an_error() {
        let mut clip = solid("a", 0.0, 1.0);
        clip.source = ClipSource::Media {
            asset: "nope".into(),
            in_point: 0.0,
            speed: 1.0,
        };
        let doc = Document {
            tracks: vec![track(TrackKind::Video, vec![clip])],
            ..Default::default()
        };
        let report = validate(&doc);
        assert!(!report.is_renderable());
        assert!(
            report
                .errors()
                .any(|i| i.message.contains("unknown asset `nope`"))
        );
    }

    #[test]
    fn overlapping_clips_on_one_track_are_an_error() {
        let doc = Document {
            tracks: vec![track(
                TrackKind::Video,
                vec![solid("a", 0.0, 2.0), solid("b", 1.0, 2.0)],
            )],
            ..Default::default()
        };
        let report = validate(&doc);
        assert!(!report.is_renderable());
        assert!(report.errors().any(|i| i.message.contains("overlaps")));
    }

    #[test]
    fn back_to_back_clips_are_fine() {
        let doc = Document {
            tracks: vec![track(
                TrackKind::Video,
                vec![solid("a", 0.0, 2.0), solid("b", 2.0, 2.0)],
            )],
            ..Default::default()
        };
        assert!(validate(&doc).is_renderable());
    }

    #[test]
    fn overlap_is_detected_regardless_of_array_order() {
        let doc = Document {
            tracks: vec![track(
                TrackKind::Video,
                vec![solid("b", 1.0, 2.0), solid("a", 0.0, 2.0)],
            )],
            ..Default::default()
        };
        assert!(!validate(&doc).is_renderable());
    }

    #[test]
    fn reading_past_the_end_of_an_asset_warns_but_still_renders() {
        let mut clip = solid("a", 0.0, 10.0);
        clip.source = ClipSource::Media {
            asset: "v".into(),
            in_point: 0.0,
            speed: 1.0,
        };
        let doc = Document {
            assets: vec![Asset {
                id: "v".into(),
                kind: AssetKind::Video,
                src: "v.mp4".into(),
                duration: Some(4.0),
                width: None,
                height: None,
                has_audio: None,
            }],
            tracks: vec![track(TrackKind::Video, vec![clip])],
            ..Default::default()
        };
        let report = validate(&doc);
        assert!(report.is_renderable(), "{:?}", report.issues);
        assert!(report.warnings().any(|i| i.message.contains("freeze")));
    }

    #[test]
    fn odd_dimensions_warn_for_h264() {
        let doc = Document {
            canvas: Canvas {
                width: 1921,
                height: 1080,
                ..Default::default()
            },
            tracks: vec![track(TrackKind::Video, vec![solid("a", 0.0, 1.0)])],
            ..Default::default()
        };
        let report = validate(&doc);
        assert!(report.is_renderable());
        assert!(report.warnings().any(|i| i.message.contains("H.264")));
    }
}
