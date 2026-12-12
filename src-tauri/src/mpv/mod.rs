//! Embedded mpv backend using libmpv via FFI.
//!
//! mpv runs **in-process** (`libmpv-2.dll` on Windows, the system
//! `libmpv.so` on Linux). All commands flow through `mpv_command`, all
//! state flows back through `mpv_observe_property` / `mpv_wait_event` on a
//! dedicated event-loop thread. Only how the video reaches the screen
//! differs per platform:
//!
//! - **Windows:** we pass the Tauri main window's `HWND` to libmpv via the
//!   `wid` option and let libmpv's `gpu-next` / `gpu-context=d3d11` backend
//!   create its own DirectComposition swap chain under that HWND. Combined
//!   with `transparent: true` on the Tauri window, the WebView2 visual and
//!   mpv's swap chain compose together in the same DWM tree, so the player
//!   appears as a single window to the OS (one PID, one HWND — useful for
//!   audio mixers and window-mover scripts).
//! - **Linux:** mpv uses `vo=libmpv` and draws through the render API into
//!   the app's own OpenGL context (`crate::video_linux`), which blends the
//!   CEF offscreen UI on top. Still one window and one process.

mod event_loop;
mod ffi;
mod handle;

pub use handle::{MpvHandle, MpvPlaybackEndState, MpvTrack, MpvVideoGeometry};

/// libmpv's render API, for the Linux compositor.
#[cfg(target_os = "linux")]
pub(crate) use ffi::render;

/// Key for comparing file paths: Windows paths are case-insensitive and accept
/// both separators; Linux paths are compared as they are.
fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

/// Release mpv's handle when it has one of the given paths open (e.g. before a rename).
pub fn unload_if_loading_any_of(mpv: Option<&MpvHandle>, paths: &[String]) -> Result<(), String> {
    let Some(handle) = mpv else {
        return Ok(());
    };
    let Some(loaded) = handle.loaded_path() else {
        return Ok(());
    };
    let loaded_key = path_key(&loaded);
    if paths
        .iter()
        .any(|path| path_key(path) == loaded_key)
    {
        handle.unload()?;
    }
    Ok(())
}
