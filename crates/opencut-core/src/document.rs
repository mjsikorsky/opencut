//! The canonical OpenCut document.
//!
//! This is the contract shared by the editor, the headless renderer, and the
//! MCP server. It is deliberately declarative: a document says *what* the
//! output looks like, never *how* to draw it. Anything renderer-specific
//! belongs in the renderer.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::time::{FrameRate, TimeRange};

/// Schema version of the document format. Bump on breaking changes.
pub const SCHEMA_VERSION: u32 = 1;

fn default_version() -> u32 {
    SCHEMA_VERSION
}
fn default_true() -> bool {
    true
}
fn default_one() -> f64 {
    1.0
}
fn default_zero() -> f64 {
    0.0
}

/// An sRGB colour with straight (non-premultiplied) alpha.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    #[serde(default = "default_one")]
    pub a: f64,
}

impl Color {
    pub const BLACK: Self = Self {
        r: 0,
        g: 0,
        b: 0,
        a: 1.0,
    };
    pub const WHITE: Self = Self {
        r: 255,
        g: 255,
        b: 255,
        a: 1.0,
    };

    pub fn to_css(self) -> String {
        format!("rgba({}, {}, {}, {})", self.r, self.g, self.b, self.a)
    }
}

impl Default for Color {
    fn default() -> Self {
        Self::BLACK
    }
}

/// Output canvas settings.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Canvas {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub fps: FrameRate,
    /// Painted before any track. Also what shows through gaps in the timeline.
    #[serde(default)]
    pub background: Color,
}

impl Default for Canvas {
    fn default() -> Self {
        Self {
            width: 1920,
            height: 1080,
            fps: FrameRate::default(),
            background: Color::BLACK,
        }
    }
}

/// What kind of media an asset points at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Video,
    Image,
    Audio,
}

/// A referenced media file.
///
/// `src` is resolved relative to the document's base directory when it is not
/// absolute or a URL, so documents stay portable across machines.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    pub id: String,
    pub kind: AssetKind,
    pub src: String,
    /// Intrinsic duration in seconds, when known. Populated by `opencut probe`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    /// True when the file carries at least one audio stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_audio: Option<bool>,
}

/// How a source is fitted into its destination box.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Fit {
    /// Scale to fit entirely inside, preserving aspect ratio. Letterboxes.
    #[default]
    Contain,
    /// Scale to cover the whole box, preserving aspect ratio. Crops.
    Cover,
    /// Stretch to exactly fill, ignoring aspect ratio.
    Fill,
    /// No scaling at all.
    None,
}

/// Affine placement of a clip on the canvas.
///
/// Coordinates are normalised to the canvas: `0,0` is the centre, `x = 0.5` is
/// the right edge. This keeps documents resolution-independent, so the same
/// timeline renders correctly at 1080p and 4K.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Transform {
    #[serde(default = "default_zero")]
    pub x: f64,
    #[serde(default = "default_zero")]
    pub y: f64,
    #[serde(default = "default_one")]
    pub scale_x: f64,
    #[serde(default = "default_one")]
    pub scale_y: f64,
    /// Clockwise rotation in degrees.
    #[serde(default = "default_zero")]
    pub rotation: f64,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            rotation: 0.0,
        }
    }
}

/// Horizontal text alignment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TextAlign {
    Left,
    #[default]
    Center,
    Right,
}

/// A per-clip colour/blur adjustment. Maps onto canvas filters in the
/// renderer, which is why the set is intentionally small and CSS-shaped.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Effect {
    /// Gaussian blur radius in pixels.
    Blur { radius: f64 },
    /// `1.0` is unchanged.
    Brightness { amount: f64 },
    /// `1.0` is unchanged.
    Contrast { amount: f64 },
    /// `1.0` is unchanged, `0.0` is greyscale.
    Saturate { amount: f64 },
    /// `0.0`..=`1.0`.
    Grayscale { amount: f64 },
}

/// What a clip actually shows or plays.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClipSource {
    /// A slice of a referenced asset.
    Media {
        /// Id of an entry in [`Document::assets`].
        asset: String,
        /// Offset into the asset where playback begins, in seconds.
        #[serde(default = "default_zero", rename = "in")]
        in_point: f64,
        /// Playback rate multiplier. `2.0` plays twice as fast.
        #[serde(default = "default_one")]
        speed: f64,
    },
    /// Rendered text.
    Text {
        content: String,
        #[serde(default = "default_font_family")]
        font_family: String,
        /// Size in pixels, relative to the canvas height at 1080p and scaled
        /// proportionally at other resolutions.
        #[serde(default = "default_font_size")]
        font_size: f64,
        #[serde(default = "default_font_weight")]
        font_weight: u32,
        #[serde(default = "Color::white")]
        color: Color,
        #[serde(default)]
        align: TextAlign,
        /// Multiplier on font size.
        #[serde(default = "default_line_height")]
        line_height: f64,
    },
    /// A flat colour fill covering the canvas.
    Solid { color: Color },
}

fn default_font_family() -> String {
    "Inter, sans-serif".to_string()
}
fn default_font_size() -> f64 {
    64.0
}
fn default_font_weight() -> u32 {
    600
}
fn default_line_height() -> f64 {
    1.2
}

impl Color {
    fn white() -> Self {
        Self::WHITE
    }
}

/// A single item on a track.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Clip {
    pub id: String,
    /// Position on the timeline, in seconds.
    pub start: f64,
    /// Length on the timeline, in seconds. For media clips this is the
    /// *output* length, so it already accounts for `speed`.
    pub duration: f64,
    pub source: ClipSource,

    #[serde(default)]
    pub transform: Transform,
    #[serde(default)]
    pub fit: Fit,
    /// `0.0`..=`1.0`.
    #[serde(default = "default_one")]
    pub opacity: f64,
    /// Linear video fade from black, in seconds.
    #[serde(default = "default_zero")]
    pub fade_in: f64,
    /// Linear video fade to black, in seconds.
    #[serde(default = "default_zero")]
    pub fade_out: f64,

    /// Linear gain. Ignored for clips with no audio.
    #[serde(default = "default_one")]
    pub volume: f64,
    /// Audio fade in seconds. Independent of the video fades so you can fade a
    /// picture without ducking the sound.
    #[serde(default = "default_zero")]
    pub audio_fade_in: f64,
    #[serde(default = "default_zero")]
    pub audio_fade_out: f64,

    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effects: Vec<Effect>,
}

impl Clip {
    pub fn range(&self) -> TimeRange {
        TimeRange::new(self.start, self.duration)
    }

    pub fn end(&self) -> f64 {
        self.start + self.duration
    }

    /// Combined opacity from the clip's own `opacity` plus any active fade, at
    /// timeline time `t`. Returns `0.0` when the clip is not live.
    pub fn opacity_at(&self, t: f64) -> f64 {
        if !self.range().contains(t) {
            return 0.0;
        }
        let local = t - self.start;
        let mut a = self.opacity.clamp(0.0, 1.0);
        if self.fade_in > 0.0 && local < self.fade_in {
            a *= local / self.fade_in;
        }
        let remaining = self.duration - local;
        if self.fade_out > 0.0 && remaining < self.fade_out {
            a *= (remaining / self.fade_out).max(0.0);
        }
        a.clamp(0.0, 1.0)
    }

    /// Time inside the source asset corresponding to timeline time `t`.
    pub fn source_time_at(&self, t: f64) -> Option<f64> {
        match &self.source {
            ClipSource::Media {
                in_point, speed, ..
            } => Some(in_point + (t - self.start) * speed),
            _ => None,
        }
    }
}

/// Whether a track contributes picture or sound.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TrackKind {
    Video,
    Audio,
}

/// A lane of clips. Later tracks composite over earlier ones.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Track {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub kind: TrackKind,
    #[serde(default)]
    pub clips: Vec<Clip>,
    /// Hidden video tracks are skipped entirely by the renderer.
    #[serde(default)]
    pub hidden: bool,
    /// Muted tracks contribute no audio.
    #[serde(default)]
    pub muted: bool,
    #[serde(default = "default_one")]
    pub volume: f64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl Track {
    pub fn end(&self) -> f64 {
        self.clips.iter().map(Clip::end).fold(0.0, f64::max)
    }
}

/// A complete OpenCut project.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Document {
    /// Format version. See [`SCHEMA_VERSION`].
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub canvas: Canvas,
    #[serde(default)]
    pub assets: Vec<Asset>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    /// Explicit output length. When absent the timeline extent is used, which
    /// is almost always what you want.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
}

impl Default for Document {
    fn default() -> Self {
        Self {
            version: SCHEMA_VERSION,
            name: None,
            canvas: Canvas::default(),
            assets: Vec::new(),
            tracks: Vec::new(),
            duration: None,
        }
    }
}

impl Document {
    /// Output length in seconds: the explicit `duration` when set, otherwise
    /// the furthest clip end across all enabled tracks.
    pub fn effective_duration(&self) -> f64 {
        if let Some(d) = self.duration {
            return d.max(0.0);
        }
        self.tracks
            .iter()
            .filter(|t| t.enabled)
            .map(Track::end)
            .fold(0.0, f64::max)
    }

    /// Total frames the renderer will emit.
    pub fn frame_count(&self) -> u64 {
        self.canvas
            .fps
            .frames_for_duration(self.effective_duration())
    }

    pub fn asset(&self, id: &str) -> Option<&Asset> {
        self.assets.iter().find(|a| a.id == id)
    }

    pub fn track(&self, id: &str) -> Option<&Track> {
        self.tracks.iter().find(|t| t.id == id)
    }

    pub fn track_mut(&mut self, id: &str) -> Option<&mut Track> {
        self.tracks.iter_mut().find(|t| t.id == id)
    }

    /// Find a clip anywhere in the document, with the track that owns it.
    pub fn find_clip(&self, clip_id: &str) -> Option<(&Track, &Clip)> {
        self.tracks
            .iter()
            .find_map(|t| t.clips.iter().find(|c| c.id == clip_id).map(|c| (t, c)))
    }

    /// Every clip live at timeline time `t`, in composite order
    /// (bottom track first).
    pub fn clips_at(&self, t: f64) -> Vec<(&Track, &Clip)> {
        self.tracks
            .iter()
            .filter(|tr| tr.enabled && !tr.hidden && tr.kind == TrackKind::Video)
            .flat_map(|tr| {
                tr.clips
                    .iter()
                    .filter(move |c| c.range().contains(t))
                    .map(move |c| (tr, c))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_misspelled_field_is_an_error_rather_than_a_silent_no_op() {
        // `scale` looks right but the schema spells it scale_x/scale_y.
        // Dropping it quietly would leave an author staring at an unscaled
        // clip with nothing to explain why.
        let json = r#"{
            "canvas": { "width": 1920, "height": 1080 },
            "tracks": [{
                "id": "t1",
                "kind": "video",
                "clips": [{
                    "id": "c1",
                    "start": 0.0,
                    "duration": 1.0,
                    "source": { "type": "solid", "color": { "r": 0, "g": 0, "b": 0, "a": 1 } },
                    "transform": { "scale": 0.5 }
                }]
            }]
        }"#;
        let error = serde_json::from_str::<Document>(json)
            .unwrap_err()
            .to_string();
        assert!(error.contains("scale"), "unexpected error: {error}");
    }

    #[test]
    fn a_correctly_spelled_transform_still_parses() {
        let json = r#"{
            "canvas": { "width": 1920, "height": 1080 },
            "tracks": [{
                "id": "t1",
                "kind": "video",
                "clips": [{
                    "id": "c1",
                    "start": 0.0,
                    "duration": 1.0,
                    "source": { "type": "solid", "color": { "r": 0, "g": 0, "b": 0, "a": 1 } },
                    "transform": { "scale_x": 0.5, "scale_y": 0.5 }
                }]
            }]
        }"#;
        let doc: Document = serde_json::from_str(json).unwrap();
        assert_eq!(doc.tracks[0].clips[0].transform.scale_x, 0.5);
    }

    use super::*;

    fn clip(id: &str, start: f64, duration: f64) -> Clip {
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

    #[test]
    fn duration_falls_back_to_timeline_extent() {
        let mut doc = Document::default();
        doc.tracks.push(Track {
            id: "v1".into(),
            name: None,
            kind: TrackKind::Video,
            clips: vec![clip("a", 0.0, 2.0), clip("b", 5.0, 1.5)],
            hidden: false,
            muted: false,
            volume: 1.0,
            enabled: true,
        });
        assert_eq!(doc.effective_duration(), 6.5);
        assert_eq!(doc.frame_count(), 195);
    }

    #[test]
    fn disabled_tracks_do_not_extend_duration() {
        let mut doc = Document::default();
        doc.tracks.push(Track {
            id: "v1".into(),
            name: None,
            kind: TrackKind::Video,
            clips: vec![clip("a", 0.0, 30.0)],
            hidden: false,
            muted: false,
            volume: 1.0,
            enabled: false,
        });
        assert_eq!(doc.effective_duration(), 0.0);
    }

    #[test]
    fn fades_shape_opacity_and_clamp_outside_the_clip() {
        let mut c = clip("a", 1.0, 4.0);
        c.fade_in = 1.0;
        c.fade_out = 2.0;
        assert_eq!(c.opacity_at(0.5), 0.0, "before the clip");
        assert_eq!(c.opacity_at(1.0), 0.0, "start of fade in");
        assert!((c.opacity_at(1.5) - 0.5).abs() < 1e-9);
        assert_eq!(c.opacity_at(2.5), 1.0, "fully open between fades");
        assert!((c.opacity_at(4.0) - 0.5).abs() < 1e-9, "mid fade out");
        assert_eq!(c.opacity_at(5.0), 0.0, "after the clip");
    }

    #[test]
    fn speed_maps_timeline_time_into_the_source() {
        let mut c = clip("a", 10.0, 5.0);
        c.source = ClipSource::Media {
            asset: "x".into(),
            in_point: 2.0,
            speed: 2.0,
        };
        assert_eq!(c.source_time_at(10.0), Some(2.0));
        assert_eq!(c.source_time_at(12.0), Some(6.0));
    }
}
