//! Independently seekable eight-second MPEG-TS segments for the Android HLS reader.
use super::{
    catalog,
    files::{hex, sha256},
    http::Response,
};
use crate::media_tools::{ffmpeg_path, hidden_command, probe_duration};
use std::{
    io::Read,
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};

pub enum Part {
    Duration,
    Subtitles,
    Video { height: u32, index: u32 },
}

pub fn parse(path: &str) -> Option<(String, Part)> {
    let mut args = path.split('/');
    let id = args.next().filter(|s| catalog::is_id(s))?;
    let part = match args.next()? {
        "duration" => Part::Duration,
        "subtitles" => Part::Subtitles,
        q @ ("480" | "720") => {
            let index = args.next()?.parse().ok()?;
            if index >= 10800 {
                return None;
            }
            Part::Video {
                height: q.parse().ok()?,
                index,
            }
        }
        _ => return None,
    };
    args.next().is_none().then(|| (id.into(), part))
}

pub fn serve(database: &Path, id: &str, part: Part) -> catalog::Result<Response> {
    let Some(path) = catalog::stream_path(database, id)? else {
        return Ok(Response::empty(409));
    };
    if let Part::Duration = part {
        return Ok(Response::json(
            &serde_json::json!({"seconds":probe_duration(&path)?}),
        ));
    }
    let mut cmd = hidden_command(&ffmpeg_path()?);
    cmd.args([
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,asf,mpegts,mpeg,ogg,flv",
        "-threads",
        "2",
    ]);
    let kind = match part {
        Part::Video { height, index } => {
            let start = (index * 8).to_string();
            let (width, rate, buffer) = if height == 480 {
                (854, "700k", "1400k")
            } else {
                (1280, "1600k", "3200k")
            };
            let scale = format!("scale=w='min(iw,{width})':h='min(ih,{height})':force_original_aspect_ratio=decrease:force_divisible_by=2");
            cmd.args(["-ss", &start, "-i"]).arg(&path).args([
                "-t",
                "8",
                "-map",
                "0:V:0",
                "-map",
                "0:a:0?",
                "-vf",
                &scale,
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-threads",
                "3",
                // No B-frame timestamp shift on the first independent segment.
                "-bf",
                "0",
                "-crf",
                "23",
                "-maxrate",
                rate,
                "-bufsize",
                buffer,
                "-c:a",
                "aac",
                "-ac",
                "2",
                "-b:a",
                "96k",
                "-muxdelay",
                "0",
                // All segments share a time base, including room for encoder delay.
                // Continuity counters restart with every independent FFmpeg invocation.
                "-mpegts_flags",
                "+initial_discontinuity",
                "-output_ts_offset",
                &(index * 8 + 1).to_string(),
                "-f",
                "mpegts",
                "pipe:1",
            ]);
            "video/mp2t"
        }
        Part::Subtitles => {
            cmd.arg("-i")
                .arg(&path)
                .args(["-map", "0:s:0", "-c:s", "ass", "-f", "ass", "pipe:1"]);
            "text/x-ssa"
        }
        Part::Duration => unreachable!(),
    };
    let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(catalog::CHUNK + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let started = Instant::now();
    while child.try_wait()?.is_none() {
        if started.elapsed() > Duration::from_secs(30) {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let status = child.wait()?;
    let bytes = reader.join().map_err(|_| "encoder reader stopped")??;
    if !status.success() || bytes.is_empty() || bytes.len() as u64 > catalog::CHUNK {
        return Ok(Response::empty(422));
    }
    if catalog::stream_path(database, id)?.as_ref() != Some(&path) {
        return Ok(Response::empty(409));
    }
    let hash = hex(&sha256(&bytes));
    Ok(Response::ok(kind, bytes).with_sha(hash))
}
