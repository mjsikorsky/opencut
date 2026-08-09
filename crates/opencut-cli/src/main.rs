//! `opencut` — the command line front end for OpenCut documents.
//!
//! Rendering itself lives in the TypeScript headless package, because the
//! renderer runs inside a real browser and must share code with the editor.
//! This binary owns everything that benefits from the typed core: schema
//! export, validation, inspection, and probing.

mod probe;
mod render;

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand, ValueEnum};

use opencut_core::{Document, Severity, validate};

#[derive(Parser)]
#[command(
    name = "opencut",
    version,
    about = "Validate, inspect, and headlessly render OpenCut documents",
    long_about = None
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print the JSON Schema for the document format.
    Schema {
        /// Write to a file instead of stdout.
        #[arg(short, long)]
        output: Option<PathBuf>,
    },

    /// Check a document for problems.
    Validate {
        /// Document path, or `-` for stdin.
        document: PathBuf,
        /// Exit non-zero on warnings as well as errors.
        #[arg(long)]
        strict: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },

    /// Summarise a document: duration, frame count, tracks, assets.
    Info {
        /// Document path, or `-` for stdin.
        document: PathBuf,
        #[arg(long)]
        json: bool,
    },

    /// Fill in asset durations and dimensions using ffprobe.
    Probe {
        /// Document path, or `-` for stdin.
        document: PathBuf,
        /// Write the updated document here. Defaults to stdout.
        #[arg(short, long)]
        output: Option<PathBuf>,
        /// Rewrite the input file in place.
        #[arg(long, conflicts_with = "output")]
        in_place: bool,
    },

    /// Render a document to a video file.
    Render {
        /// Document path, or `-` for stdin.
        document: PathBuf,
        /// Output media path, e.g. `out.mp4`.
        #[arg(short, long)]
        output: PathBuf,
        /// Override the output frame rate.
        #[arg(long)]
        fps: Option<f64>,
        /// Override the output width in pixels. Height follows the document
        /// aspect ratio unless it is also given.
        #[arg(long)]
        width: Option<u32>,
        #[arg(long)]
        height: Option<u32>,
        /// Constant rate factor for x264/x265. Lower is better quality.
        #[arg(long, default_value_t = 18)]
        crf: u8,
        /// Encoder preset.
        #[arg(long, default_value = "medium")]
        preset: String,
        /// Render only this time range, in seconds, as `START:END`.
        #[arg(long, value_name = "START:END")]
        range: Option<String>,
        /// Write a single frame at this timestamp instead of a video.
        #[arg(long, value_name = "SECONDS", conflicts_with = "range")]
        still: Option<f64>,
        /// Skip the audio pass entirely.
        #[arg(long)]
        no_audio: bool,
        /// Number of browser pages capturing frames in parallel.
        #[arg(long, default_value_t = 1)]
        concurrency: u16,
        /// Emit newline-delimited JSON progress on stderr.
        #[arg(long)]
        progress: bool,
        /// Print the headless command that would run, then exit.
        #[arg(long)]
        dry_run: bool,
    },

    /// Write a small example document to get started.
    Init {
        /// Where to write the document.
        #[arg(default_value = "project.opencut.json")]
        output: PathBuf,
        #[arg(long, value_enum, default_value_t = Template::Title)]
        template: Template,
    },
}

#[derive(Copy, Clone, ValueEnum)]
enum Template {
    /// A title card over a solid background.
    Title,
    /// An empty 1080p timeline.
    Empty,
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    match Cli::parse().command {
        Command::Schema { output } => cmd_schema(output),
        Command::Validate {
            document,
            strict,
            json,
        } => cmd_validate(&document, strict, json),
        Command::Info { document, json } => cmd_info(&document, json),
        Command::Probe {
            document,
            output,
            in_place,
        } => cmd_probe(&document, output, in_place),
        Command::Render {
            document,
            output,
            fps,
            width,
            height,
            crf,
            preset,
            range,
            still,
            no_audio,
            concurrency,
            progress,
            dry_run,
        } => {
            let opts = render::RenderOptions {
                output,
                fps,
                width,
                height,
                crf,
                preset,
                range: range.as_deref().map(parse_range).transpose()?,
                still,
                no_audio,
                concurrency,
                progress,
                dry_run,
            };
            render::run(&document, opts)
        }
        Command::Init { output, template } => cmd_init(&output, template),
    }
}

/// Read a document from a path, or from stdin when the path is `-`.
fn load(path: &Path) -> Result<Document> {
    let json = read_source(path)?;
    let doc: Document = serde_json::from_str(&json)
        .with_context(|| format!("could not parse {}", display_source(path)))?;
    Ok(doc)
}

fn read_source(path: &Path) -> Result<String> {
    if path == Path::new("-") {
        if std::io::stdin().is_terminal() {
            bail!("reading from stdin but no input was piped in");
        }
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .context("failed to read document from stdin")?;
        Ok(buf)
    } else {
        std::fs::read_to_string(path).with_context(|| format!("could not read {}", path.display()))
    }
}

fn display_source(path: &Path) -> String {
    if path == Path::new("-") {
        "<stdin>".into()
    } else {
        path.display().to_string()
    }
}

fn parse_range(raw: &str) -> Result<(f64, f64)> {
    let (a, b) = raw
        .split_once(':')
        .with_context(|| format!("range must look like START:END, got `{raw}`"))?;
    let start: f64 = a.trim().parse().context("range start is not a number")?;
    let end: f64 = b.trim().parse().context("range end is not a number")?;
    if end <= start {
        bail!("range end ({end}) must be greater than start ({start})");
    }
    Ok((start, end))
}

fn cmd_schema(output: Option<PathBuf>) -> Result<()> {
    let schema = opencut_core::json_schema();
    match output {
        Some(path) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).ok();
            }
            std::fs::write(&path, format!("{schema}\n"))
                .with_context(|| format!("could not write {}", path.display()))?;
            eprintln!("wrote schema to {}", path.display());
        }
        None => println!("{schema}"),
    }
    Ok(())
}

fn cmd_validate(path: &Path, strict: bool, json: bool) -> Result<()> {
    let doc = load(path)?;
    let report = validate(&doc);

    if json {
        let payload = serde_json::json!({
            "renderable": report.is_renderable(),
            "duration": doc.effective_duration(),
            "frames": doc.frame_count(),
            "issues": report.issues.iter().map(|i| serde_json::json!({
                "severity": i.severity.to_string(),
                "path": i.path,
                "message": i.message,
            })).collect::<Vec<_>>(),
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
    } else if report.issues.is_empty() {
        println!("{} is valid", display_source(path));
    } else {
        for issue in &report.issues {
            let marker = match issue.severity {
                Severity::Error => "✗",
                Severity::Warning => "!",
            };
            println!("{marker} {} {}", issue.path, issue.message);
        }
        let errors = report.errors().count();
        let warnings = report.warnings().count();
        println!("\n{errors} error(s), {warnings} warning(s)");
    }

    let failed = !report.is_renderable() || (strict && report.warnings().next().is_some());
    if failed {
        std::process::exit(1);
    }
    Ok(())
}

fn cmd_info(path: &Path, json: bool) -> Result<()> {
    let doc = load(path)?;
    let duration = doc.effective_duration();
    let frames = doc.frame_count();
    let clips: usize = doc.tracks.iter().map(|t| t.clips.len()).sum();

    if json {
        let payload = serde_json::json!({
            "name": doc.name,
            "version": doc.version,
            "canvas": { "width": doc.canvas.width, "height": doc.canvas.height,
                        "fps": doc.canvas.fps.as_f64() },
            "duration": duration,
            "frames": frames,
            "tracks": doc.tracks.iter().map(|t| serde_json::json!({
                "id": t.id, "kind": t.kind, "clips": t.clips.len(),
                "enabled": t.enabled, "muted": t.muted, "hidden": t.hidden,
            })).collect::<Vec<_>>(),
            "assets": doc.assets.iter().map(|a| serde_json::json!({
                "id": a.id, "kind": a.kind, "src": a.src, "duration": a.duration,
            })).collect::<Vec<_>>(),
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!("{}", doc.name.as_deref().unwrap_or("(untitled)"));
    println!(
        "  {}x{} @ {} fps",
        doc.canvas.width, doc.canvas.height, doc.canvas.fps
    );
    println!("  {} ({} frames)", format_timecode(duration), frames);
    println!("  {} track(s), {clips} clip(s)", doc.tracks.len());
    for track in &doc.tracks {
        let mut flags = Vec::new();
        if !track.enabled {
            flags.push("disabled");
        }
        if track.hidden {
            flags.push("hidden");
        }
        if track.muted {
            flags.push("muted");
        }
        let suffix = if flags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", flags.join(", "))
        };
        println!(
            "    {} ({:?}, {} clips){suffix}",
            track.id,
            track.kind,
            track.clips.len()
        );
    }
    if !doc.assets.is_empty() {
        println!("  assets:");
        for asset in &doc.assets {
            let dur = asset
                .duration
                .map(|d| format!(" {d:.3}s"))
                .unwrap_or_default();
            println!("    {} → {}{dur}", asset.id, asset.src);
        }
    }
    Ok(())
}

fn cmd_probe(path: &Path, output: Option<PathBuf>, in_place: bool) -> Result<()> {
    if in_place && path == Path::new("-") {
        bail!("--in-place needs a real file, not stdin");
    }

    let mut doc = load(path)?;
    let base = if path == Path::new("-") {
        std::env::current_dir()?
    } else {
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or(std::env::current_dir()?)
    };

    let mut probed = 0usize;
    for asset in &mut doc.assets {
        if asset.src.starts_with("http://") || asset.src.starts_with("https://") {
            eprintln!("skipping remote asset {} ({})", asset.id, asset.src);
            continue;
        }
        let resolved = base.join(&asset.src);
        match probe::probe(&resolved) {
            Ok(result) => {
                probe::apply(asset, &result);
                probed += 1;
            }
            Err(err) => eprintln!("could not probe {}: {err:#}", asset.id),
        }
    }
    eprintln!("probed {probed} of {} asset(s)", doc.assets.len());

    let json = serde_json::to_string_pretty(&doc)?;
    let target = if in_place {
        Some(path.to_path_buf())
    } else {
        output
    };
    match target {
        Some(p) => std::fs::write(&p, format!("{json}\n"))
            .with_context(|| format!("could not write {}", p.display()))?,
        None => println!("{json}"),
    }
    Ok(())
}

fn cmd_init(output: &Path, template: Template) -> Result<()> {
    if output.exists() {
        bail!("{} already exists", output.display());
    }
    let json = match template {
        Template::Empty => include_str!("templates/empty.json"),
        Template::Title => include_str!("templates/title.json"),
    };
    // Parse before writing so a broken template never ships silently.
    let doc: Document = serde_json::from_str(json).context("built-in template is invalid")?;
    debug_assert!(validate(&doc).is_renderable());

    std::fs::write(output, json)
        .with_context(|| format!("could not write {}", output.display()))?;
    eprintln!("wrote {}", output.display());
    eprintln!(
        "render it with: opencut render {} -o out.mp4",
        output.display()
    );
    Ok(())
}

/// `H:MM:SS.mmm`, dropping the hours when they are zero.
fn format_timecode(seconds: f64) -> String {
    let total_ms = (seconds * 1000.0).round().max(0.0) as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let s = total_s % 60;
    let m = (total_s / 60) % 60;
    let h = total_s / 3600;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}.{ms:03}")
    } else {
        format!("{m}:{s:02}.{ms:03}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timecode_formats_hours_only_when_needed() {
        assert_eq!(format_timecode(0.0), "0:00.000");
        assert_eq!(format_timecode(6.5), "0:06.500");
        assert_eq!(format_timecode(125.25), "2:05.250");
        assert_eq!(format_timecode(3725.5), "1:02:05.500");
    }

    #[test]
    fn ranges_parse_and_reject_inverted_input() {
        assert_eq!(parse_range("1:2.5").unwrap(), (1.0, 2.5));
        assert_eq!(parse_range(" 0 : 10 ").unwrap(), (0.0, 10.0));
        assert!(parse_range("5:1").is_err());
        assert!(parse_range("nope").is_err());
    }

    #[test]
    fn built_in_templates_are_valid_documents() {
        for json in [
            include_str!("templates/empty.json"),
            include_str!("templates/title.json"),
        ] {
            let doc: Document = serde_json::from_str(json).expect("template parses");
            let report = validate(&doc);
            // The empty template intentionally has no clips, so only the title
            // one must be renderable.
            if !doc.tracks.iter().all(|t| t.clips.is_empty()) {
                assert!(report.is_renderable(), "{:?}", report.issues);
            }
        }
    }

    #[test]
    fn cli_definition_is_internally_consistent() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
    }
}
