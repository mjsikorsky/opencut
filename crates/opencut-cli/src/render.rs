//! `opencut render` — hands the document to the headless renderer.
//!
//! The renderer itself is TypeScript running a real browser, so this module's
//! whole job is to fail fast on a bad document, resolve the headless entry
//! point, and forward a well-formed argument list.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};

use opencut_core::{Document, Severity, validate};

/// Everything `opencut render` accepts, already parsed.
pub struct RenderOptions {
    pub output: PathBuf,
    pub fps: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub crf: u8,
    pub preset: String,
    pub range: Option<(f64, f64)>,
    pub still: Option<f64>,
    pub no_audio: bool,
    pub concurrency: u16,
    pub progress: bool,
    pub dry_run: bool,
}

/// How the headless renderer will be launched.
#[derive(Debug, Clone, PartialEq)]
pub enum Runner {
    /// An explicit executable from `OPENCUT_HEADLESS_BIN`.
    Binary(PathBuf),
    /// A script run through bun or node, found inside the repo.
    Script { runtime: String, entry: PathBuf },
}

impl Runner {
    fn program(&self) -> String {
        match self {
            Runner::Binary(p) => p.display().to_string(),
            Runner::Script { runtime, .. } => runtime.clone(),
        }
    }

    fn leading_args(&self) -> Vec<String> {
        match self {
            Runner::Binary(_) => Vec::new(),
            Runner::Script { entry, .. } => vec![entry.display().to_string()],
        }
    }
}

pub fn run(document: &Path, opts: RenderOptions) -> Result<()> {
    let doc = load_for_render(document)?;
    check_range(&doc, &opts)?;

    let runner = locate_runner()?;
    let args = build_args(document, &opts);

    if opts.dry_run {
        println!(
            "{} {}",
            runner.program(),
            runner
                .leading_args()
                .into_iter()
                .chain(args)
                .map(|a| shell_quote(&a))
                .collect::<Vec<_>>()
                .join(" ")
        );
        return Ok(());
    }

    let mut command = Command::new(runner.program());
    command
        .args(runner.leading_args())
        .args(&args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    let status = command.status().with_context(|| {
        format!(
            "could not start the headless renderer via `{}`",
            runner.program()
        )
    })?;

    if !status.success() {
        bail!(
            "headless render failed with exit code {}",
            status.code().unwrap_or(-1)
        );
    }
    Ok(())
}

/// Parse and validate, refusing to spawn a browser for a document that cannot
/// possibly render. Warnings are printed but do not stop the render.
fn load_for_render(path: &Path) -> Result<Document> {
    let json = if path == Path::new("-") {
        use std::io::Read;
        let mut buf = String::new();
        std::io::stdin().read_to_string(&mut buf)?;
        buf
    } else {
        std::fs::read_to_string(path)
            .with_context(|| format!("could not read {}", path.display()))?
    };

    let doc: Document = serde_json::from_str(&json).context("document is not valid JSON")?;
    let report = validate(&doc);

    for issue in report.warnings() {
        eprintln!("warning: {} {}", issue.path, issue.message);
    }
    if !report.is_renderable() {
        let detail = report
            .issues
            .iter()
            .filter(|i| i.severity == Severity::Error)
            .map(|i| format!("  {} {}", i.path, i.message))
            .collect::<Vec<_>>()
            .join("\n");
        bail!("document cannot be rendered:\n{detail}");
    }
    Ok(doc)
}

/// A range outside the timeline produces an empty file, which is a confusing
/// thing to discover after the fact.
fn check_range(doc: &Document, opts: &RenderOptions) -> Result<()> {
    let duration = doc.effective_duration();
    if let Some((start, end)) = opts.range {
        if start >= duration {
            bail!("range starts at {start}s but the document is only {duration:.3}s long");
        }
        if end > duration + 1e-6 {
            eprintln!(
                "warning: range ends at {end}s, past the {duration:.3}s timeline; \
                 the render will stop at the end of the timeline"
            );
        }
    }
    if let Some(t) = opts.still
        && (t < 0.0 || t >= duration)
    {
        bail!("still at {t}s is outside the {duration:.3}s timeline");
    }
    if opts.concurrency == 0 {
        bail!("--concurrency must be at least 1");
    }
    Ok(())
}

fn build_args(document: &Path, opts: &RenderOptions) -> Vec<String> {
    let mut args = vec![
        "render".to_string(),
        document.display().to_string(),
        "--output".into(),
        opts.output.display().to_string(),
        "--crf".into(),
        opts.crf.to_string(),
        "--preset".into(),
        opts.preset.clone(),
        "--concurrency".into(),
        opts.concurrency.to_string(),
    ];
    if let Some(fps) = opts.fps {
        args.push("--fps".into());
        args.push(fps.to_string());
    }
    if let Some(w) = opts.width {
        args.push("--width".into());
        args.push(w.to_string());
    }
    if let Some(h) = opts.height {
        args.push("--height".into());
        args.push(h.to_string());
    }
    if let Some((start, end)) = opts.range {
        args.push("--range".into());
        args.push(format!("{start}:{end}"));
    }
    if let Some(t) = opts.still {
        args.push("--still".into());
        args.push(t.to_string());
    }
    if opts.no_audio {
        args.push("--no-audio".into());
    }
    if opts.progress {
        args.push("--progress".into());
    }
    args
}

/// Find something that can run the headless package.
///
/// Resolution order is explicit override, then a checked-out repo, so a
/// developer working in the monorepo never has to configure anything.
fn locate_runner() -> Result<Runner> {
    if let Some(bin) = std::env::var_os("OPENCUT_HEADLESS_BIN") {
        let path = PathBuf::from(bin);
        if !path.exists() {
            bail!(
                "OPENCUT_HEADLESS_BIN points at {} which does not exist",
                path.display()
            );
        }
        // The override is usually a compiled binary, but pointing it at the
        // source entry point is the natural thing to do when embedding this
        // in another tool, so honour a script path too rather than failing
        // with a bare "permission denied".
        if is_script(&path) {
            return Ok(Runner::Script {
                runtime: script_runtime()?,
                entry: path,
            });
        }
        return Ok(Runner::Binary(path));
    }

    let entry = find_headless_entry().context(
        "could not find the headless renderer. Run inside the OpenCut repo, or set \
         OPENCUT_HEADLESS_BIN to an executable that accepts the same arguments",
    )?;

    Ok(Runner::Script {
        runtime: script_runtime()?,
        entry,
    })
}

/// Whether a path should be handed to a JavaScript runtime rather than exec'd.
fn is_script(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("ts" | "js" | "mjs" | "cjs" | "tsx")
    )
}

/// bun is what the repo pins, but node runs the built output too.
fn script_runtime() -> Result<String> {
    if which("bun").is_some() {
        Ok("bun".to_string())
    } else if which("node").is_some() {
        Ok("node".to_string())
    } else {
        bail!("neither bun nor node is on PATH; one of them is needed to render")
    }
}

/// Walk up from the current directory looking for `apps/headless/src/cli.ts`.
fn find_headless_entry() -> Option<PathBuf> {
    let mut dir = std::env::current_dir().ok()?;
    loop {
        let candidate = dir.join("apps/headless/src/cli.ts");
        if candidate.exists() {
            return Some(candidate);
        }
        if !dir.pop() {
            return None;
        }
    }
}

fn which(program: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths).find_map(|dir| {
        let candidate = dir.join(program);
        candidate.is_file().then_some(candidate)
    })
}

/// Quote an argument for the `--dry-run` output so it can be pasted into a
/// shell verbatim.
fn shell_quote(arg: &str) -> String {
    if !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_alphanumeric() || "-_./:=".contains(c))
    {
        arg.to_string()
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opencut_core::{Canvas, Clip, ClipSource, Color, Fit, Track, TrackKind, Transform};

    #[test]
    fn source_entry_points_are_treated_as_scripts() {
        for path in ["apps/headless/src/cli.ts", "dist/cli.js", "dist/cli.mjs"] {
            assert!(
                is_script(Path::new(path)),
                "{path} should run via a runtime"
            );
        }
    }

    #[test]
    fn compiled_binaries_are_executed_directly() {
        for path in ["/usr/local/bin/opencut-headless", "target/release/render"] {
            assert!(!is_script(Path::new(path)), "{path} should be exec'd");
        }
    }

    fn doc_of(duration: f64) -> Document {
        Document {
            canvas: Canvas::default(),
            tracks: vec![Track {
                id: "v1".into(),
                name: None,
                kind: TrackKind::Video,
                clips: vec![Clip {
                    id: "c1".into(),
                    start: 0.0,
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
                }],
                hidden: false,
                muted: false,
                volume: 1.0,
                enabled: true,
            }],
            ..Default::default()
        }
    }

    fn opts() -> RenderOptions {
        RenderOptions {
            output: PathBuf::from("out.mp4"),
            fps: None,
            width: None,
            height: None,
            crf: 18,
            preset: "medium".into(),
            range: None,
            still: None,
            no_audio: false,
            concurrency: 1,
            progress: false,
            dry_run: false,
        }
    }

    #[test]
    fn optional_flags_are_omitted_when_unset() {
        let args = build_args(Path::new("p.json"), &opts());
        assert!(!args.iter().any(|a| a == "--fps"));
        assert!(!args.iter().any(|a| a == "--no-audio"));
        assert_eq!(args[0], "render");
        assert_eq!(args[1], "p.json");
    }

    #[test]
    fn set_flags_are_forwarded_with_their_values() {
        let mut o = opts();
        o.fps = Some(24.0);
        o.range = Some((1.0, 3.0));
        o.no_audio = true;
        o.progress = true;
        let args = build_args(Path::new("p.json"), &o);
        let pos = |flag: &str| args.iter().position(|a| a == flag).expect(flag);
        assert_eq!(args[pos("--fps") + 1], "24");
        assert_eq!(args[pos("--range") + 1], "1:3");
        assert!(args.iter().any(|a| a == "--no-audio"));
        assert!(args.iter().any(|a| a == "--progress"));
    }

    #[test]
    fn a_still_outside_the_timeline_is_rejected() {
        let doc = doc_of(2.0);
        let mut o = opts();
        o.still = Some(5.0);
        assert!(check_range(&doc, &o).is_err());
        o.still = Some(1.0);
        assert!(check_range(&doc, &o).is_ok());
    }

    #[test]
    fn a_range_starting_past_the_end_is_rejected() {
        let doc = doc_of(2.0);
        let mut o = opts();
        o.range = Some((3.0, 4.0));
        assert!(check_range(&doc, &o).is_err());
        // Overrunning the end is only a warning, because trimming is obvious.
        o.range = Some((1.0, 9.0));
        assert!(check_range(&doc, &o).is_ok());
    }

    #[test]
    fn zero_concurrency_is_rejected() {
        let mut o = opts();
        o.concurrency = 0;
        assert!(check_range(&doc_of(2.0), &o).is_err());
    }

    #[test]
    fn shell_quoting_only_kicks_in_when_needed() {
        assert_eq!(shell_quote("--fps"), "--fps");
        assert_eq!(shell_quote("out.mp4"), "out.mp4");
        assert_eq!(shell_quote("my file.mp4"), "'my file.mp4'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }
}
