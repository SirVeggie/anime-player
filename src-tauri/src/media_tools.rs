// On Linux nothing calls this yet: jobs/ is still Windows-only (phase 4) and the Linux
// command list is filled in with the player (phase 3).
#![cfg_attr(not(windows), allow(dead_code))]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

/// GUI release builds have no console; without this, ffmpeg/ffprobe flash CMD windows.
pub fn hidden_command(program: &Path) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn find_on_path(file_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(file_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// A bundled helper tool: beside the executable, then in the dev tree under `libs/<dev_dir>`,
/// then on PATH. Windows releases ship the tools beside the exe; Linux uses the system's.
fn find_tool(name: &str, dev_dir: &str, setup_hint: &str) -> Result<PathBuf, String> {
    let file_name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe
        .parent()
        .ok_or_else(|| "failed to resolve exe directory".to_string())?;
    let beside = dir.join(&file_name);
    if beside.is_file() {
        return Ok(beside);
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dev = manifest.join("libs").join(dev_dir).join(&file_name);
    if dev.is_file() {
        return Ok(dev);
    }
    if let Some(on_path) = find_on_path(&file_name) {
        return Ok(on_path);
    }
    Err(format!(
        "{file_name} not found beside the app, in the dev tree, or on PATH — {setup_hint}"
    ))
}

pub fn ffmpeg_path() -> Result<PathBuf, String> {
    find_tool(
        "ffmpeg",
        "ffmpeg",
        if cfg!(windows) {
            "run: npm run setup:ffmpeg, or install ffmpeg and add it to PATH"
        } else {
            "install ffmpeg (e.g. pacman -S ffmpeg)"
        },
    )
}

pub fn ffprobe_path() -> Result<PathBuf, String> {
    let file_name = format!("ffprobe{}", std::env::consts::EXE_SUFFIX);
    let ffmpeg = ffmpeg_path()?;
    let beside_ffmpeg = ffmpeg.with_file_name(&file_name);
    if beside_ffmpeg.is_file() {
        return Ok(beside_ffmpeg);
    }
    if let Some(path_probe) = find_on_path(&file_name) {
        return Ok(path_probe);
    }
    Err(format!(
        "{file_name} not found beside ffmpeg or on PATH — {}",
        if cfg!(windows) {
            "run: npm run setup:ffmpeg, or install ffmpeg and add it to PATH"
        } else {
            "install ffmpeg (e.g. pacman -S ffmpeg)"
        }
    ))
}

pub fn fpcalc_path() -> Result<PathBuf, String> {
    find_tool(
        "fpcalc",
        "chromaprint",
        if cfg!(windows) {
            "run: npm run setup:chromaprint, or install Chromaprint fpcalc and add it to PATH"
        } else {
            "install Chromaprint (e.g. pacman -S chromaprint)"
        },
    )
}

pub fn normalized_video_path(path: &str) -> Result<PathBuf, String> {
    let path_buf = PathBuf::from(path);
    if !path_buf.is_file() {
        return Err(format!("video file not found: {path}"));
    }
    path_buf
        .canonicalize()
        .map_err(|e| format!("failed to canonicalize {path}: {e}"))
}

pub fn cache_key(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("failed to stat {}: {e}", path.display()))?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let canonical = crate::paths::cache_identity(&path.to_string_lossy());
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    canonical.hash(&mut hasher);
    meta.len().hash(&mut hasher);
    modified.hash(&mut hasher);
    Ok(format!("{:016x}", hasher.finish()))
}

pub fn normalized_video_path_key(path: &str) -> String {
    crate::paths::video_path_key(path)
}

/// Average frame rate from the first video stream (`r_frame_rate`), or 24 when unknown.
pub fn probe_video_fps(path: &Path) -> Result<f64, String> {
    let ffprobe = ffprobe_path()?;
    let output = hidden_command(&ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=r_frame_rate",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("failed to run ffprobe: {e}"))?;
    if !output.status.success() {
        return Ok(24.0);
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let trimmed = text.trim();
    if let Some((num, den)) = trimmed.split_once('/') {
        let n: f64 = num.trim().parse().unwrap_or(0.0);
        let d: f64 = den.trim().parse().unwrap_or(1.0);
        if n > 0.0 && d > 0.0 {
            return Ok(n / d);
        }
    } else if let Ok(fps) = trimmed.parse::<f64>() {
        if fps > 0.0 {
            return Ok(fps);
        }
    }
    Ok(24.0)
}

pub fn probe_duration(path: &Path) -> Result<f64, String> {
    let ffprobe = ffprobe_path()?;
    let output = hidden_command(&ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("failed to run ffprobe: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ffprobe failed for {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.trim()
        .parse::<f64>()
        .map_err(|e| format!("invalid duration from ffprobe: {e}"))
}

/// Decode mono PCM (`s16le`) for a time range. Returns samples at `sample_rate` Hz.
pub fn extract_pcm_range(
    path: &Path,
    start_sec: f64,
    duration_sec: f64,
    sample_rate: u32,
) -> Result<Vec<i16>, String> {
    if duration_sec <= 0.0 {
        return Ok(Vec::new());
    }
    let ffmpeg = ffmpeg_path()?;
    let output = hidden_command(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error"])
        .args([
            "-ss",
            &format!("{start_sec:.3}"),
            "-t",
            &format!("{duration_sec:.3}"),
        ])
        .arg("-i")
        .arg(path)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            &sample_rate.to_string(),
            "-f",
            "s16le",
            "-",
        ])
        .output()
        .map_err(|e| format!("failed to run ffmpeg: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ffmpeg pcm extract failed for {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let bytes = output.stdout;
    let mut samples = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
    }
    Ok(samples)
}
