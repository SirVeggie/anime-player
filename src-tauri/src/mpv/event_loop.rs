//! Background thread that drains libmpv's event queue and republishes
//! the interesting bits as Tauri events.
//!
//! We observe a small set of properties that the React UI needs to drive
//! its custom controls bar:
//!
//! - `time-pos`     — current playback position in seconds.
//! - `duration`     — total duration of the loaded file in seconds.
//! - `pause`        — current pause flag.
//! - `eof-reached`  — true when playback has finished.
//!
//! Additionally `MPV_EVENT_PLAYBACK_RESTART` is emitted as
//! `mpv://playback-restart` so the UI can reveal the transparent compositor
//! only after the first frame / decoder restart (avoids a desktop flash while
//! the file is still opening).
//!
//! Each property change is fanned out as `mpv://<name>` so the frontend
//! can `listen("mpv://time-pos", ...)`.

use std::ffi::{c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use super::ffi::{
    mpv_event_id, mpv_format, mpv_observe_property, mpv_wait_event, MpvEventProperty,
};

#[derive(Serialize, Clone, Debug)]
#[serde(untagged)]
enum PropPayload {
    Bool(bool),
    Float(f64),
    Null,
}

const TIME_POS_ID: u64 = 1;
const DURATION_ID: u64 = 2;
const PAUSE_ID: u64 = 3;
const EOF_REACHED_ID: u64 = 4;

fn observe(ctx: *mut c_void, id: u64, name: &str, format: mpv_format) {
    let Ok(c_name) = CString::new(name) else {
        return;
    };
    unsafe {
        mpv_observe_property(ctx, id, c_name.as_ptr(), format);
    }
}

pub fn run_event_loop(ctx: *mut c_void, app_handle: AppHandle, stop: Arc<AtomicBool>) {
    if ctx.is_null() {
        return;
    }

    observe(ctx, TIME_POS_ID, "time-pos", mpv_format::MPV_FORMAT_DOUBLE);
    observe(ctx, DURATION_ID, "duration", mpv_format::MPV_FORMAT_DOUBLE);
    observe(ctx, PAUSE_ID, "pause", mpv_format::MPV_FORMAT_FLAG);
    observe(
        ctx,
        EOF_REACHED_ID,
        "eof-reached",
        mpv_format::MPV_FORMAT_FLAG,
    );

    #[cfg(target_os = "linux")]
    let mut playback = linux::PlaybackState::default();

    while !stop.load(Ordering::Acquire) {
        // -1.0 == block forever (until mpv_wakeup or an event arrives);
        // we rely on mpv_wakeup() in MpvHandle::drop to break out.
        let event_ptr = unsafe { mpv_wait_event(ctx, -1.0) };
        if event_ptr.is_null() {
            continue;
        }
        let event = unsafe { &*event_ptr };
        #[cfg(target_os = "linux")]
        playback.on_event(ctx, event);
        match event.event_id {
            mpv_event_id::MPV_EVENT_NONE => continue,
            mpv_event_id::MPV_EVENT_SHUTDOWN => break,
            mpv_event_id::MPV_EVENT_PROPERTY_CHANGE => {
                handle_property_change(&app_handle, event.reply_userdata, event.data);
            }
            mpv_event_id::MPV_EVENT_END_FILE => {
                let _ = app_handle.emit("mpv://end-file", ());
            }
            mpv_event_id::MPV_EVENT_FILE_LOADED => {
                let _ = app_handle.emit("mpv://file-loaded", ());
            }
            mpv_event_id::MPV_EVENT_PLAYBACK_RESTART => {
                let _ = app_handle.emit("mpv://playback-restart", ());
            }
            _ => {}
        }
    }
}

fn handle_property_change(app_handle: &AppHandle, id: u64, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let prop = unsafe { &*(data as *const MpvEventProperty) };
    let name = if prop.name.is_null() {
        return;
    } else {
        match unsafe { CStr::from_ptr(prop.name) }.to_str() {
            Ok(s) => s,
            Err(_) => return,
        }
    };

    let payload = decode_property(prop);
    let event_name = format!("mpv://{name}");
    let _ = app_handle.emit(event_name.as_str(), payload);
    // id is unused but kept around so future code can verify the
    // observation matches the property name we expected.
    let _ = id;
}

fn decode_property(prop: &MpvEventProperty) -> PropPayload {
    if prop.data.is_null() {
        return PropPayload::Null;
    }
    match prop.format {
        mpv_format::MPV_FORMAT_FLAG => {
            let value = unsafe { *(prop.data as *const i32) };
            PropPayload::Bool(value != 0)
        }
        mpv_format::MPV_FORMAT_DOUBLE => {
            let value = unsafe { *(prop.data as *const f64) };
            PropPayload::Float(value)
        }
        mpv_format::MPV_FORMAT_INT64 => {
            let value = unsafe { *(prop.data as *const i64) };
            PropPayload::Float(value as f64)
        }
        _ => PropPayload::Null,
    }
}

/// Linux: the app's compositor draws the video (see `video_linux`). This thread is
/// the one place that feeds it mpv state, since the render thread must never call
/// mpv's client API.
#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{c_void, CString};

    use super::super::ffi::{mpv_event_id, mpv_set_option_string, MpvEvent, MpvEventProperty};
    use super::{mpv_format, PAUSE_ID};

    #[derive(Default)]
    pub struct PlaybackState {
        loaded: bool,
        paused: bool,
        display_fps: f64,
        title: Option<String>,
        inhibit: Option<std::sync::mpsc::Sender<()>>,
    }

    impl PlaybackState {
        pub fn on_event(&mut self, ctx: *mut c_void, event: &MpvEvent) {
            match event.event_id {
                mpv_event_id::MPV_EVENT_FILE_LOADED => self.loaded = true,
                mpv_event_id::MPV_EVENT_PLAYBACK_RESTART
                    if std::env::var("ANIME_PLAYER_VIDEO_STATS").as_deref() == Ok("1") =>
                {
                    use super::super::ffi::{mpv_free, mpv_get_property_string};
                    let property = |name: &std::ffi::CStr| {
                        let ptr = unsafe { mpv_get_property_string(ctx, name.as_ptr()) };
                        if ptr.is_null() {
                            return "-".to_owned();
                        }
                        let value = unsafe { std::ffi::CStr::from_ptr(ptr) }
                            .to_string_lossy()
                            .into_owned();
                        unsafe { mpv_free(ptr.cast()) };
                        value
                    };
                    println!(
                        "[video] codec={} hwdec={} ao={} mute={}",
                        property(c"video-format"),
                        property(c"hwdec-current"),
                        property(c"current-ao"),
                        property(c"mute"),
                    );
                }
                mpv_event_id::MPV_EVENT_END_FILE | mpv_event_id::MPV_EVENT_IDLE => {
                    self.loaded = false
                }
                mpv_event_id::MPV_EVENT_PROPERTY_CHANGE
                    if event.reply_userdata == PAUSE_ID && !event.data.is_null() =>
                {
                    let prop = unsafe { &*(event.data as *const MpvEventProperty) };
                    if prop.format == mpv_format::MPV_FORMAT_FLAG && !prop.data.is_null() {
                        self.paused = unsafe { *(prop.data as *const i32) } != 0;
                    }
                }
                _ => {}
            }
            let media_changed = match event.event_id {
                mpv_event_id::MPV_EVENT_FILE_LOADED => {
                    self.title = media_title(ctx);
                    true
                }
                mpv_event_id::MPV_EVENT_END_FILE | mpv_event_id::MPV_EVENT_IDLE => {
                    self.title = None;
                    true
                }
                mpv_event_id::MPV_EVENT_PROPERTY_CHANGE => event.reply_userdata == PAUSE_ID,
                _ => false,
            };
            if media_changed {
                crate::mpris::set_playback(self.loaded, self.paused, self.title.clone());
            }
            let playing = self.loaded && !self.paused;
            if playing != self.inhibit.is_some() {
                crate::video_linux::set_playback_active(playing);
                self.inhibit = playing.then(inhibit_idle);
            }
            self.apply_display_fps(ctx);
        }

        /// display-resample needs the display's refresh rate, which the compositor
        /// measures from its vsync-paced swaps (under XWayland that is the primary
        /// output's rate, wherever the window is).
        fn apply_display_fps(&mut self, ctx: *mut c_void) {
            let Some(fps) = crate::video_linux::measured_display_fps() else {
                return;
            };
            if (fps - self.display_fps).abs() < 0.05 {
                return;
            }
            self.display_fps = fps;
            let (Ok(name), Ok(value)) = (
                CString::new("display-fps-override"),
                CString::new(format!("{fps:.3}")),
            ) else {
                return;
            };
            unsafe { mpv_set_option_string(ctx, name.as_ptr(), value.as_ptr()) };
        }
    }

    fn media_title(ctx: *mut c_void) -> Option<String> {
        use super::super::ffi::{mpv_free, mpv_get_property_string};
        let ptr = unsafe { mpv_get_property_string(ctx, c"media-title".as_ptr()) };
        if ptr.is_null() {
            return None;
        }
        let title = unsafe { std::ffi::CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
        unsafe { mpv_free(ptr.cast()) };
        Some(title)
    }

    impl Drop for PlaybackState {
        fn drop(&mut self) {
            crate::video_linux::set_playback_active(false);
            crate::mpris::set_playback(false, false, None);
        }
    }

    // Keep bus round trips off mpv's event loop. Dropping the sender on pause,
    // EOF or teardown releases the cookie even if Inhibit is still in flight.
    fn inhibit_idle() -> std::sync::mpsc::Sender<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Err(error) = hold_inhibitor(rx) {
                crate::crash_log::log("WARN", &format!("Playback idle inhibitor: {error}"));
            }
        });
        tx
    }

    fn hold_inhibitor(rx: std::sync::mpsc::Receiver<()>) -> zbus::Result<()> {
        const SERVICE: &str = "org.freedesktop.ScreenSaver";
        let bus = zbus::blocking::connection::Builder::session()?
            .method_timeout(std::time::Duration::from_secs(2))
            .build()?;
        let proxy =
            zbus::blocking::Proxy::new(&bus, SERVICE, "/org/freedesktop/ScreenSaver", SERVICE)?;
        let cookie: u32 = proxy.call("Inhibit", &("Anime Player", "Playing video"))?;
        let _ = rx.recv();
        proxy.call("UnInhibit", &(cookie,))
    }
}
