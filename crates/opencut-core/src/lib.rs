//! # opencut-core
//!
//! The canonical OpenCut document model.
//!
//! Everything that consumes an OpenCut project — the editor, the headless
//! renderer, the MCP server — agrees on the types in this crate. The crate is
//! deliberately dependency-light and has no I/O beyond serde so it can be
//! compiled to WebAssembly for the browser later without changes.
//!
//! ```
//! use opencut_core::{Document, validate};
//!
//! let doc: Document = serde_json::from_str(r#"{
//!   "canvas": { "width": 1920, "height": 1080 },
//!   "tracks": [{
//!     "id": "v1",
//!     "kind": "video",
//!     "clips": [{
//!       "id": "c1", "start": 0, "duration": 2,
//!       "source": { "type": "solid", "color": { "r": 20, "g": 20, "b": 30 } }
//!     }]
//!   }]
//! }"#).unwrap();
//!
//! assert_eq!(doc.frame_count(), 60);
//! assert!(validate(&doc).is_renderable());
//! ```

pub mod document;
pub mod time;
pub mod validate;

pub use document::{
    Asset, AssetKind, Canvas, Clip, ClipSource, Color, Document, Effect, Fit, SCHEMA_VERSION,
    TextAlign, Track, TrackKind, Transform,
};
pub use time::{FrameRate, TimeRange};
pub use validate::{Issue, Report, Severity, validate};

use thiserror::Error;

/// Errors raised when loading a document.
#[derive(Debug, Error)]
pub enum Error {
    #[error("could not parse document: {0}")]
    Parse(#[from] serde_json::Error),
    #[error("document is not renderable:\n{0}")]
    Invalid(String),
}

/// Parse a document from JSON without running semantic validation.
pub fn parse(json: &str) -> Result<Document, Error> {
    Ok(serde_json::from_str(json)?)
}

/// Parse a document and reject it if validation finds any errors.
///
/// Warnings are not fatal and are discarded here; use [`validate`] directly
/// when you want to surface them.
pub fn parse_validated(json: &str) -> Result<Document, Error> {
    let doc = parse(json)?;
    let report = validate(&doc);
    if !report.is_renderable() {
        let detail = report
            .errors()
            .map(|i| format!("  {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        return Err(Error::Invalid(detail));
    }
    Ok(doc)
}

/// The JSON Schema for [`Document`], as a pretty-printed string.
///
/// This is the single source of truth consumed by the TypeScript packages, so
/// the schema can never drift from the Rust types.
pub fn json_schema() -> String {
    let schema = schemars::schema_for!(Document);
    serde_json::to_string_pretty(&schema).expect("schema serializes")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_describes_the_document_root() {
        let schema: serde_json::Value = serde_json::from_str(&json_schema()).unwrap();
        assert_eq!(schema["title"], "Document");
        assert!(schema["properties"]["tracks"].is_object());
        assert!(schema["properties"]["canvas"].is_object());
    }

    #[test]
    fn documents_round_trip_through_json() {
        let json = r#"{
          "name": "demo",
          "canvas": { "width": 1280, "height": 720, "fps": { "num": 30000, "den": 1001 } },
          "tracks": [{
            "id": "v1", "kind": "video",
            "clips": [{
              "id": "c1", "start": 0, "duration": 1.5,
              "source": { "type": "text", "content": "hi" },
              "effects": [{ "type": "blur", "radius": 4 }]
            }]
          }]
        }"#;
        let doc = parse(json).unwrap();
        let again = parse(&serde_json::to_string(&doc).unwrap()).unwrap();
        assert_eq!(again.canvas.fps.num, 30000);
        assert_eq!(again.tracks[0].clips[0].effects.len(), 1);
        assert_eq!(again.name.as_deref(), Some("demo"));
    }

    #[test]
    fn parse_validated_rejects_a_broken_document() {
        let json = r#"{ "tracks": [] }"#;
        let err = parse_validated(json).unwrap_err();
        assert!(matches!(err, Error::Invalid(_)));
    }
}
