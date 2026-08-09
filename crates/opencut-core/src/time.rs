//! Time primitives.
//!
//! The document stores times as `f64` seconds because that is what authoring
//! tools and JSON round-trip cleanly. Rendering, however, is frame-quantised,
//! so every conversion between seconds and frame indices goes through
//! [`FrameRate`] to keep the headless renderer and the editor in agreement.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A rational frame rate, e.g. `30000/1001` for 29.97 fps.
///
/// Rationals are used rather than a bare float so that NTSC rates survive
/// serialization without drifting a frame every few minutes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FrameRate {
    /// Numerator, e.g. `30000`.
    pub num: u32,
    /// Denominator, e.g. `1001`.
    pub den: u32,
}

impl FrameRate {
    pub const FPS_24: Self = Self { num: 24, den: 1 };
    pub const FPS_25: Self = Self { num: 25, den: 1 };
    pub const FPS_30: Self = Self { num: 30, den: 1 };
    pub const FPS_60: Self = Self { num: 60, den: 1 };
    pub const NTSC_30: Self = Self {
        num: 30000,
        den: 1001,
    };

    pub const fn new(num: u32, den: u32) -> Self {
        Self { num, den }
    }

    /// Frames per second as a float. Use only for display and for building
    /// ffmpeg arguments; prefer the integer helpers for anything that decides
    /// which frame is rendered.
    pub fn as_f64(self) -> f64 {
        f64::from(self.num) / f64::from(self.den)
    }

    /// Duration of a single frame, in seconds.
    pub fn frame_duration(self) -> f64 {
        f64::from(self.den) / f64::from(self.num)
    }

    /// The presentation timestamp of `frame`, in seconds.
    ///
    /// This is the exact instant the headless renderer seeks to, so it must be
    /// derived from the rational rather than by accumulating `1/fps`.
    pub fn frame_to_seconds(self, frame: u64) -> f64 {
        (frame as f64) * f64::from(self.den) / f64::from(self.num)
    }

    /// Number of whole frames needed to cover `seconds`.
    ///
    /// Rounds up so a 1.5 s clip at 30 fps yields 45 frames rather than
    /// silently dropping the tail.
    pub fn frames_for_duration(self, seconds: f64) -> u64 {
        if seconds <= 0.0 {
            return 0;
        }
        let exact = seconds * f64::from(self.num) / f64::from(self.den);
        // Guard against float noise turning 45.0 into 45.000000000000006.
        let rounded = (exact - exact.round()).abs() < 1e-9;
        if rounded {
            exact.round() as u64
        } else {
            exact.ceil() as u64
        }
    }

    /// Snap `seconds` to the nearest frame boundary.
    pub fn quantize(self, seconds: f64) -> f64 {
        let frame = (seconds * f64::from(self.num) / f64::from(self.den)).round();
        self.frame_to_seconds(frame.max(0.0) as u64)
    }

    pub fn is_valid(self) -> bool {
        self.num > 0 && self.den > 0
    }
}

impl Default for FrameRate {
    fn default() -> Self {
        Self::FPS_30
    }
}

impl std::fmt::Display for FrameRate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.den == 1 {
            write!(f, "{}", self.num)
        } else {
            write!(f, "{}/{}", self.num, self.den)
        }
    }
}

/// A half-open time range `[start, start + duration)` in seconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TimeRange {
    pub start: f64,
    pub duration: f64,
}

impl TimeRange {
    pub fn new(start: f64, duration: f64) -> Self {
        Self { start, duration }
    }

    pub fn end(self) -> f64 {
        self.start + self.duration
    }

    pub fn contains(self, t: f64) -> bool {
        t >= self.start && t < self.end()
    }

    /// True when the two ranges share any instant. Touching ranges
    /// (`a.end == b.start`) do not overlap, which is what lets clips sit
    /// back-to-back on a track.
    pub fn overlaps(self, other: Self) -> bool {
        self.start < other.end() && other.start < self.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ntsc_frame_timing_does_not_drift() {
        let fps = FrameRate::NTSC_30;
        // One hour of 29.97 content is 107892 frames; the last frame must land
        // just under 3600 s, not past it.
        let t = fps.frame_to_seconds(107_891);
        assert!(t < 3600.0, "frame 107891 landed at {t}");
        assert!(t > 3599.9, "frame 107891 landed at {t}");
    }

    #[test]
    fn duration_rounds_up_but_tolerates_float_noise() {
        assert_eq!(FrameRate::FPS_30.frames_for_duration(1.5), 45);
        assert_eq!(FrameRate::FPS_30.frames_for_duration(1.0 / 3.0), 10);
        assert_eq!(FrameRate::FPS_30.frames_for_duration(0.0), 0);
        // 0.1 s at 30 fps is 3 frames exactly in real maths, 3.0000000000000004
        // in floats. It must not become 4.
        assert_eq!(FrameRate::FPS_30.frames_for_duration(0.1), 3);
    }

    #[test]
    fn touching_ranges_do_not_overlap() {
        let a = TimeRange::new(0.0, 2.0);
        let b = TimeRange::new(2.0, 2.0);
        assert!(!a.overlaps(b));
        assert!(a.overlaps(TimeRange::new(1.999, 1.0)));
    }
}
