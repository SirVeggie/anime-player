//! Phase 0 spike: CEF offscreen (windowless) UI composited over libmpv video
//! in one window. Linux only.
//!
//! Build: `CARGO_HOME=$PWD/target/cargo-home CEF_PATH=<cef_linux_x86_64 dir> cargo build --release`,
//! then `./measure.sh <label>` (muted run, CPU samples into run/) or run `run/osr-mpv-spike` directly
//! with `SPIKE_FILE=/path/to/video.mkv`. run/ holds symlinks to the CEF runtime files.
//!
//! Env: SPIKE_FILE, SPIKE_MUTE=0 (sound on), SPIKE_HWDEC (auto-safe), SPIKE_VSYNC=0,
//! SPIKE_VIDEO_SYNC (display-resample), SPIKE_DISPLAY_FPS (119.88), SPIKE_UI_FPS (120),
//! SPIKE_STATIC (no UI animation). Debug switches from the CPU hunt: SPIKE_NO_IDLE_FIX,
//! SPIKE_NO_COMPOSITOR, SPIKE_WINDOWED, SPIKE_DECOR, SPIKE_OPAQUE, SPIKE_NO_WLR,
//! SPIKE_NO_HANDLER, SPIKE_PTRACE (for profile.sh / gdb-sample.sh).

mod compositor;
mod idle_fix;
mod mpv;

use std::cell::{Cell, RefCell};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use cef::rc::Rc;
use cef::{ImplBrowser, ImplBrowserHost, ImplRenderHandler, RenderHandler, WrapRenderHandler};
use raw_window_handle::RawWindowHandle;
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_runtime_cef::{AsCefWebviewAttributes, Cef, Offscreen, OffscreenView};
use winit::event::{ElementState, MouseScrollDelta, WindowEvent};
use winit::keyboard::{Key, NamedKey};

static SHARED: OnceLock<Arc<compositor::Shared>> = OnceLock::new();
static PLAYER: OnceLock<mpv::Mpv> = OnceLock::new();

fn shared() -> &'static Arc<compositor::Shared> {
    SHARED.get_or_init(Default::default)
}

thread_local! {
    /// CEF UI thread (the main thread): the offscreen browser, taken from its render handler.
    static BROWSER: RefCell<Option<cef::Browser>> = const { RefCell::new(None) };
    static STARTED: Cell<bool> = const { Cell::new(false) };
    static MODIFIERS: Cell<u32> = const { Cell::new(0) };
    static BUTTONS: Cell<u32> = const { Cell::new(0) };
    static POINTER: Cell<(i32, i32)> = const { Cell::new((0, 0)) };
    static LAST_CLICK: Cell<Option<(Instant, u32, i32)>> = const { Cell::new(None) };
}

// cef_event_flags_t
const SHIFT: u32 = 1 << 1;
const CONTROL: u32 = 1 << 2;
const ALT: u32 = 1 << 3;
const LEFT_BUTTON: u32 = 1 << 4;
const MIDDLE_BUTTON: u32 = 1 << 5;
const RIGHT_BUTTON: u32 = 1 << 6;

fn scale_of(view: &OffscreenView) -> f64 {
    view.window().map(|w| w.scale_factor()).unwrap_or(1.0)
}

fn logical_size(view: &OffscreenView) -> (i32, i32) {
    let scale = scale_of(view);
    let size = view.bounds().size.to_logical::<f64>(scale);
    if size.width >= 1.0 && size.height >= 1.0 {
        return (size.width.round() as i32, size.height.round() as i32);
    }
    let surface = view.window().map(|w| w.surface_size()).unwrap_or_default();
    ((surface.width as f64 / scale).round().max(1.0) as i32, (surface.height as f64 / scale).round().max(1.0) as i32)
}

fn remember_browser(browser: Option<&mut cef::Browser>) {
    if let Some(browser) = browser {
        BROWSER.with(|slot| {
            if slot.borrow().is_none() {
                // Offscreen browsers default to 30 fps; match the display.
                if let Some(host) = browser.host() {
                    host.set_windowless_frame_rate(
                        std::env::var("SPIKE_UI_FPS").ok().and_then(|v| v.parse().ok()).unwrap_or(120),
                    );
                }
                *slot.borrow_mut() = Some(browser.clone());
            }
        });
    }
}

cef::wrap_render_handler! {
    struct UiRenderHandler {
        view: OffscreenView,
    }

    impl RenderHandler {
        fn view_rect(&self, browser: Option<&mut cef::Browser>, rect: Option<&mut cef::Rect>) {
            remember_browser(browser);
            if let Some(rect) = rect {
                let (w, h) = logical_size(&self.view);
                *rect = cef::Rect { x: 0, y: 0, width: w, height: h };
            }
        }

        fn screen_info(&self, _browser: Option<&mut cef::Browser>, info: Option<&mut cef::ScreenInfo>) -> std::os::raw::c_int {
            let Some(info) = info else { return 0 };
            let (w, h) = logical_size(&self.view);
            info.device_scale_factor = scale_of(&self.view) as f32;
            info.rect = cef::Rect { x: 0, y: 0, width: w, height: h };
            info.available_rect = info.rect.clone();
            1
        }

        fn on_paint(
            &self,
            browser: Option<&mut cef::Browser>,
            type_: cef::PaintElementType,
            dirty_rects: Option<&[cef::Rect]>,
            buffer: *const u8,
            width: std::os::raw::c_int,
            height: std::os::raw::c_int,
        ) {
            remember_browser(browser);
            if type_ != cef::PaintElementType::default() || buffer.is_null() || width <= 0 || height <= 0 {
                return;
            }
            let bytes = unsafe { std::slice::from_raw_parts(buffer, (width * height * 4) as usize) };
            let rects: Vec<compositor::DirtyRect> = dirty_rects
                .unwrap_or_default()
                .iter()
                .map(|r| compositor::DirtyRect { x: r.x, y: r.y, w: r.width, h: r.height })
                .collect();
            shared().paint(bytes, width, height, &rects);
        }
    }
}

fn with_host(f: impl FnOnce(cef::BrowserHost)) {
    BROWSER.with(|slot| {
        if let Some(host) = slot.borrow().as_ref().and_then(|b| b.host()) {
            f(host);
        }
    });
}

fn mouse_event(window: &dyn winit::window::Window, x: f64, y: f64) -> cef::MouseEvent {
    let scale = window.scale_factor();
    let (x, y) = ((x / scale).round() as i32, (y / scale).round() as i32);
    POINTER.set((x, y));
    cef::MouseEvent { x, y, modifiers: MODIFIERS.get() | BUTTONS.get() }
}

fn windows_key_code(key: &Key) -> Option<i32> {
    Some(match key {
        Key::Named(named) => match named {
            NamedKey::Enter => 0x0D,
            NamedKey::Tab => 0x09,
            NamedKey::Escape => 0x1B,
            NamedKey::Backspace => 0x08,
            NamedKey::Delete => 0x2E,
            NamedKey::ArrowLeft => 0x25,
            NamedKey::ArrowUp => 0x26,
            NamedKey::ArrowRight => 0x27,
            NamedKey::ArrowDown => 0x28,
            NamedKey::Home => 0x24,
            NamedKey::End => 0x23,
            NamedKey::F11 => 0x7A,
            NamedKey::Shift => 0x10,
            NamedKey::Control => 0x11,
            NamedKey::Alt => 0x12,
            _ => return None,
        },
        Key::Character(text) => {
            let c = text.chars().next()?.to_ascii_uppercase();
            if c == ' ' || c.is_ascii_alphanumeric() {
                c as i32
            } else {
                return None;
            }
        }
        _ => return None,
    })
}

fn key_event(kind: cef::sys::cef_key_event_type_t, code: i32, character: u16) -> cef::KeyEvent {
    cef::KeyEvent {
        size: std::mem::size_of::<cef::sys::_cef_key_event_t>(),
        type_: cef::KeyEventType::from(kind),
        modifiers: MODIFIERS.get(),
        windows_key_code: code,
        native_key_code: 0,
        is_system_key: 0,
        character,
        unmodified_character: character,
        focus_on_editable_field: 0,
    }
}

thread_local! {
    static EVENT_COUNTS: RefCell<(Instant, std::collections::BTreeMap<String, u32>)> =
        RefCell::new((Instant::now(), Default::default()));
}

/// Debug: prints how many native window events of each kind arrive, every 5 s.
fn count_event(event: &WindowEvent) {
    let name = format!("{event:?}");
    let name = name.split(|c: char| !c.is_alphanumeric()).next().unwrap_or("?").to_string();
    EVENT_COUNTS.with(|counts| {
        let mut counts = counts.borrow_mut();
        *counts.1.entry(name).or_default() += 1;
        if counts.0.elapsed().as_secs() >= 5 {
            println!("[spike events/5s] {:?}", counts.1);
            counts.1.clear();
            counts.0 = Instant::now();
        }
    });
}

/// Native input, resize and redraw for the offscreen window, on the main thread.
fn on_window_event(
    _label: &str,
    _event_loop: &dyn winit::event_loop::ActiveEventLoop,
    window: Arc<dyn winit::window::Window>,
    event: &WindowEvent,
) {
    if !STARTED.get() {
        let handle = window.rwh_06_window_handle().window_handle().map(|h| h.as_raw());
        if let Ok(RawWindowHandle::Xlib(handle)) = handle {
            STARTED.set(true);
            // Debug: CEF offscreen alone, without the child window, GL or mpv.
            if std::env::var("SPIKE_NO_COMPOSITOR").is_ok() {
                return;
            }
            let size = window.surface_size();
            let file = std::env::var("SPIKE_FILE").unwrap_or_default();
            compositor::spawn(handle.window as u64, (size.width, size.height), shared().clone(), file, |player| {
                let _ = PLAYER.set(player);
            });
        }
    }
    count_event(event);
    match event {
        WindowEvent::SurfaceResized(size) => shared().resize(size.width, size.height),
        WindowEvent::Focused(focused) => with_host(|host| host.set_focus(*focused as i32)),
        WindowEvent::ModifiersChanged(mods) => {
            let state = mods.state();
            let mut flags = 0;
            if state.shift_key() {
                flags |= SHIFT;
            }
            if state.control_key() {
                flags |= CONTROL;
            }
            if state.alt_key() {
                flags |= ALT;
            }
            MODIFIERS.set(flags);
        }
        WindowEvent::PointerMoved { position, .. } => {
            let ev = mouse_event(&*window, position.x, position.y);
            with_host(|host| host.send_mouse_move_event(Some(&ev), 0));
        }
        WindowEvent::PointerLeft { .. } => {
            let (x, y) = POINTER.get();
            let ev = cef::MouseEvent { x, y, modifiers: MODIFIERS.get() };
            with_host(|host| host.send_mouse_move_event(Some(&ev), 1));
        }
        WindowEvent::PointerButton { state, position, button, .. } => {
            use cef::sys::cef_mouse_button_type_t as B;
            let Some(mouse) = button.clone().mouse_button() else { return };
            let (kind, flag) = match mouse {
                winit::event::MouseButton::Left => (B::MBT_LEFT, LEFT_BUTTON),
                winit::event::MouseButton::Middle => (B::MBT_MIDDLE, MIDDLE_BUTTON),
                winit::event::MouseButton::Right => (B::MBT_RIGHT, RIGHT_BUTTON),
                _ => return,
            };
            let up = *state == ElementState::Released;
            let ev = mouse_event(&*window, position.x, position.y);
            let mut clicks = 1;
            if !up {
                let now = Instant::now();
                if let Some((at, last_flag, count)) = LAST_CLICK.get() {
                    if last_flag == flag && now.duration_since(at).as_millis() < 400 {
                        clicks = count + 1;
                    }
                }
                LAST_CLICK.set(Some((now, flag, clicks)));
                BUTTONS.set(BUTTONS.get() | flag);
            } else {
                clicks = LAST_CLICK.get().map(|(_, _, c)| c).unwrap_or(1);
                BUTTONS.set(BUTTONS.get() & !flag);
            }
            with_host(|host| {
                host.send_mouse_click_event(Some(&ev), cef::MouseButtonType::from(kind), up as i32, clicks)
            });
        }
        WindowEvent::MouseWheel { delta, .. } => {
            let (dx, dy) = match delta {
                MouseScrollDelta::LineDelta(x, y) => ((x * 120.0) as i32, (y * 120.0) as i32),
                MouseScrollDelta::PixelDelta(p) => (p.x as i32, p.y as i32),
                _ => return,
            };
            let (x, y) = POINTER.get();
            let ev = cef::MouseEvent { x, y, modifiers: MODIFIERS.get() | BUTTONS.get() };
            with_host(|host| host.send_mouse_wheel_event(Some(&ev), dx, dy));
        }
        WindowEvent::KeyboardInput { event, .. } => {
            use cef::sys::cef_key_event_type_t as K;
            let pressed = event.state == ElementState::Pressed;
            let code = windows_key_code(&event.logical_key).unwrap_or(0);
            with_host(|host| {
                host.send_key_event(Some(&key_event(if pressed { K::KEYEVENT_RAWKEYDOWN } else { K::KEYEVENT_KEYUP }, code, 0)));
                if pressed {
                    let text = event.text.as_ref().map(|t| t.to_string()).unwrap_or_default();
                    let text = if code == 0x0D { "\r".to_string() } else { text };
                    for unit in text.encode_utf16().filter(|u| *u >= 0x20 || *u == 0x0D) {
                        host.send_key_event(Some(&key_event(K::KEYEVENT_CHAR, code, unit)));
                    }
                }
            });
        }
        _ => {}
    }
}

#[tauri::command]
fn toggle_pause() -> Result<(), String> {
    PLAYER.get().ok_or("mpv not ready")?.command(&["cycle", "pause"])
}

#[tauri::command]
fn seek_percent(percent: f64) -> Result<(), String> {
    PLAYER.get().ok_or("mpv not ready")?.command(&["seek", &format!("{percent:.3}"), "absolute-percent"])
}

#[tauri::command]
fn stats() -> serde_json::Value {
    let stats = shared().stats.lock().unwrap();
    serde_json::json!({ "text": stats.text, "time": stats.time, "percent": stats.percent })
}

extern "C" {
    fn prctl(option: i32, ...) -> i32;
}

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    // Debug: let a sibling profiler (eu-stack/gdb) attach under ptrace_scope=1.
    if std::env::var("SPIKE_PTRACE").is_ok() {
        const PR_SET_PTRACER: i32 = 0x59616d61;
        unsafe { prctl(PR_SET_PTRACER, -1i64) };
    }
    let mut runtime = Cef::default();
    if std::env::var("SPIKE_NO_WLR").is_err() {
        runtime = runtime.with_settings(|settings| settings.windowless_rendering_enabled = 1);
    }
    if std::env::var("SPIKE_NO_HANDLER").is_err() {
        runtime = runtime.on_window_event(on_window_event);
    }
    tauri::Builder::default()
        .runtime(runtime)
        .invoke_handler(tauri::generate_handler![toggle_pause, seek_percent, stats])
        .setup(|app| {
            if std::env::var("SPIKE_NO_IDLE_FIX").is_err() {
                let destroyed = idle_fix::destroy_chromium_work_source();
                eprintln!("[spike] idle fix: destroyed {destroyed} Chromium GLib work source(s)");
            }
            let page = if std::env::var("SPIKE_STATIC").is_ok() { "index.html?static" } else { "index.html" };
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()))
                .title("OSR mpv spike")
                .inner_size(1280.0, 800.0)
                // Debug toggles for the main-thread CPU hunt.
                .decorations(std::env::var("SPIKE_DECOR").is_ok())
                .transparent(std::env::var("SPIKE_OPAQUE").is_err());
            let attrs = builder.runtime_specific_attributes_mut().as_cef_webview_attributes_mut().unwrap();
            // Debug: SPIKE_WINDOWED=1 keeps a normal windowed browser, as a CPU baseline.
            if std::env::var("SPIKE_WINDOWED").is_err() {
                attrs.offscreen = Some(Offscreen::new(|view| UiRenderHandler::new(view)));
            }
            builder.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the spike");
}
