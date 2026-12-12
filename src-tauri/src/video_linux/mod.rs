//! Linux video path. CEF runs the main window's webview offscreen (windowless), and this
//! module composites its paint over libmpv's OpenGL output in that one window:
//!
//! - `paint`: CEF's render handler (view size, scale, paint buffers) and cursor changes.
//! - `compositor`: an X11 child window inside the app window with an EGL/OpenGL context on
//!   its own render thread. It draws mpv through the render API, then blends the UI on top.
//! - `input`: native window events (pointer, wheel, keys, focus, resize) forwarded to CEF.
//!
//! The render thread never calls mpv's client API (that deadlocks mpv's VO setup); the mpv
//! event-loop thread feeds it playback state instead (`set_playback_active`).
//!
//! Proven first in `spikes/osr-mpv`; see the Linux port plan for the measurements.

mod compositor;
pub mod desktop;
mod input;
mod paint;

use std::ffi::c_void;

pub use input::on_window_event;

/// Label of the app's main window, the only one composited.
pub const MAIN_WINDOW: &str = "main";

/// The CEF offscreen settings for the main window's webview.
pub fn offscreen() -> tauri_runtime_cef::Offscreen {
    paint::offscreen()
}

/// Hands an initialized mpv context to the compositor, which creates its render context.
pub fn attach_mpv(ctx: *mut c_void) -> Result<(), String> {
    compositor::shared().attach_mpv(ctx)
}

/// Frees the compositor's render context; returns once it is gone, so mpv can be destroyed.
pub fn detach_mpv() {
    compositor::shared().detach_mpv();
}

/// Whether a file is playing: the compositor then renders every vsync instead of on change.
pub fn set_playback_active(active: bool) {
    compositor::shared().set_playing(active);
}

/// The display refresh rate measured from vsync-paced swaps while playing, once known.
pub fn measured_display_fps() -> Option<f64> {
    compositor::shared().display_fps()
}
