//! Hyprland knows the real output and fullscreen state of the XWayland surface.
//! GTK's reported scale can stay at 1 across all outputs with force_zero_scaling.
use serde_json::Value;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static ZOOM: AtomicU64 = AtomicU64::new(1f64.to_bits());

pub fn zoom() -> f64 {
    f64::from_bits(ZOOM.load(Ordering::Relaxed))
}

fn request(command: &str) -> Option<String> {
    let path = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?)
        .join("hypr")
        .join(std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")?)
        .join(".socket.sock");
    let mut socket = UnixStream::connect(path).ok()?;
    socket
        .set_read_timeout(Some(Duration::from_millis(300)))
        .ok()?;
    socket.write_all(command.as_bytes()).ok()?;
    let mut response = String::new();
    socket.read_to_string(&mut response).ok()?;
    Some(response)
}

fn query(command: &str) -> Option<Value> {
    serde_json::from_str(&request(command)?).ok()
}

fn client() -> Option<Value> {
    let mut clients = query("j/clients")?;
    let window = clients.as_array_mut()?.iter_mut().find(|c| {
        c["pid"] == std::process::id() && c["class"] == "anime-player" && c["mapped"] == true
    })?;
    Some(window.take())
}

fn output_zoom(native: f64, scale: f64, unscaled: bool) -> f64 {
    if unscaled && scale > 0.0 && native > 0.0 {
        (scale / native).clamp(0.25, 5.0)
    } else {
        1.0
    }
}

#[tauri::command]
pub async fn refresh_monitor_scale(
    window: tauri::WebviewWindow,
    initial: bool,
) -> Result<(), String> {
    let Some(client) = client() else {
        return Ok(());
    };
    let monitors = query("j/monitors").ok_or("no outputs")?;
    let scale = monitors
        .as_array()
        .and_then(|outputs| outputs.iter().find(|m| m["id"] == client["monitor"]))
        .and_then(|m| m["scale"].as_f64())
        .ok_or("unknown output")?;
    let Some(setting) = query("j/getoption xwayland:force_zero_scaling") else {
        return Ok(());
    };
    let factor = output_zoom(
        window.scale_factor().unwrap_or(1.0),
        scale,
        setting["bool"] == true,
    );
    // Browser zoom keeps viewport units, pointer events and CSS media queries in sync.
    if initial || (zoom() - factor).abs() > 0.001 {
        window.set_zoom(factor).map_err(|e| e.to_string())?;
        ZOOM.store(factor.to_bits(), Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_fullscreen(
    window: tauri::WebviewWindow,
    enabled: Option<bool>,
) -> Result<bool, String> {
    if let Some(client) = client() {
        let current = client["fullscreen"].as_u64().unwrap_or_default() & 2 != 0;
        let Some(next) = enabled else {
            return Ok(current);
        };
        if next == current {
            return Ok(current);
        }
        let action = if next { "set" } else { "unset" };
        let cmd = format!("/eval hl.dispatch(hl.dsp.window.fullscreen({{window='pid:{}', mode='fullscreen', action='{action}'}}))", std::process::id());
        if request(&cmd).as_deref() == Some("ok") {
            return Ok(next);
        }
    }
    if let Some(next) = enabled {
        window.set_fullscreen(next).map_err(|e| e.to_string())?;
        Ok(next)
    } else {
        window.is_fullscreen().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn desktop_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    if let Some(client) = client() {
        if !super::input::left_down() || client["fullscreen"] != 0 {
            return Ok(());
        }
        // The drag dispatcher targets the active window. Check ownership in the same request.
        let cmd = format!("/eval local w=hl.get_active_window(); if w and w.pid=={} then hl.dispatch(hl.dsp.window.drag()) end", std::process::id());
        if request(&cmd).as_deref() == Some("ok") {
            return Ok(());
        }
    }
    if super::input::left_down() {
        window.start_dragging().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_player_cursor_hidden(hidden: bool) {
    super::compositor::shared().hide_cursor(hidden);
}

#[test]
fn compensates_only_for_missing_scale() {
    assert_eq!(output_zoom(1., 1.3333334, true), 1.3333334);
    assert_eq!(output_zoom(2., 2., true), 1.);
    assert_eq!(output_zoom(1., 1.5, false), 1.);
    assert_eq!(output_zoom(1., 1., true), 1.);
}
