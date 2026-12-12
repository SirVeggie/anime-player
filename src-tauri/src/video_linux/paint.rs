//! CEF's side of the offscreen webview: its render handler (view size, screen scale and
//! paint buffers, handed to the compositor) and cursor changes.

use std::cell::{Cell, RefCell};
use std::sync::Arc;

use cef::rc::Rc;
use cef::sys::cef_cursor_type_t as Ct;
use cef::{ImplBrowser, ImplBrowserHost, ImplRenderHandler, RenderHandler, WrapRenderHandler};
use tauri_runtime_cef::{Offscreen, OffscreenView};
use winit::cursor::{Cursor, CursorIcon};

use super::compositor::{self, DirtyRect};

/// CEF paints offscreen views at 30 fps unless told otherwise.
const UI_FRAME_RATE: i32 = 120;

thread_local! {
    /// The main window's offscreen browser (CEF UI thread, which is the main thread).
    static CURSOR_HIDDEN: Cell<bool> = const { Cell::new(false) };
    static BROWSER: RefCell<Option<cef::Browser>> = const { RefCell::new(None) };
}

/// Runs `f` with the main window's browser host, once CEF has created it.
pub(super) fn with_host(f: impl FnOnce(cef::BrowserHost)) {
    BROWSER.with(|slot| {
        if let Some(host) = slot.borrow().as_ref().and_then(|browser| browser.host()) {
            f(host);
        }
    });
}

fn remember_browser(browser: Option<&mut cef::Browser>) {
    let Some(browser) = browser else { return };
    BROWSER.with(|slot| {
        if slot.borrow().is_none() {
            if let Some(host) = browser.host() {
                host.set_windowless_frame_rate(UI_FRAME_RATE);
            }
            *slot.borrow_mut() = Some(browser.clone());
        }
    });
}

fn scale_of(view: &OffscreenView) -> f64 {
    view.window().map(|window| window.scale_factor()).unwrap_or(1.0)
}

/// The view's size in logical pixels; the window's while the runtime hasn't laid it out yet.
fn logical_size(view: &OffscreenView) -> (i32, i32) {
    let scale = scale_of(view);
    let size = view.bounds().size.to_logical::<f64>(scale);
    if size.width >= 1.0 && size.height >= 1.0 {
        return (size.width.round() as i32, size.height.round() as i32);
    }
    let surface = view.window().map(|window| window.surface_size()).unwrap_or_default();
    (
        (surface.width as f64 / scale).round().max(1.0) as i32,
        (surface.height as f64 / scale).round().max(1.0) as i32,
    )
}

cef::wrap_render_handler! {
    struct UiRenderHandler {
        view: OffscreenView,
    }

    impl RenderHandler {
        fn view_rect(&self, browser: Option<&mut cef::Browser>, rect: Option<&mut cef::Rect>) {
            remember_browser(browser);
            if let Some(rect) = rect {
                let (width, height) = logical_size(&self.view);
                *rect = cef::Rect { x: 0, y: 0, width, height };
            }
        }

        fn screen_info(
            &self,
            _browser: Option<&mut cef::Browser>,
            info: Option<&mut cef::ScreenInfo>,
        ) -> std::os::raw::c_int {
            let Some(info) = info else { return 0 };
            let (width, height) = logical_size(&self.view);
            info.device_scale_factor = scale_of(&self.view) as f32;
            info.rect = cef::Rect { x: 0, y: 0, width, height };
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
            // The app draws its own dropdowns and menus, so only the view itself is painted.
            if type_ != cef::PaintElementType::default() || buffer.is_null() || width <= 0 || height <= 0 {
                return;
            }
            let bytes = unsafe { std::slice::from_raw_parts(buffer, (width * height * 4) as usize) };
            let rects: Vec<DirtyRect> = dirty_rects
                .unwrap_or_default()
                .iter()
                .map(|r| DirtyRect { x: r.x, y: r.y, w: r.width, h: r.height })
                .collect();
            compositor::shared().paint(bytes, width, height, &rects);
        }
    }
}

pub fn offscreen() -> Offscreen {
    let mut offscreen = Offscreen::new(|view| UiRenderHandler::new(view));
    offscreen.cursor_handler = Some(Arc::new(on_cursor));
    offscreen
}

/// Player visibility owns hiding. CEF can report a stale CSS cursor on click
/// and omit its matching restore when controls return under a moving pointer.
pub(super) fn set_cursor_hidden(hidden: bool) {
    CURSOR_HIDDEN.set(hidden);
    super::input::with_window(|window| window.set_cursor_visible(!hidden));
}

fn on_cursor(cursor: cef::CursorType, _info: Option<&cef::CursorInfo>) {
    if CURSOR_HIDDEN.get() {
        return;
    }
    super::input::with_window(|window| {
        window.set_cursor(Cursor::Icon(cursor_icon(Ct::from(cursor))));
    });
}

fn cursor_icon(cursor: Ct) -> CursorIcon {
    match cursor {
        Ct::CT_CROSS => CursorIcon::Crosshair,
        Ct::CT_HAND => CursorIcon::Pointer,
        Ct::CT_IBEAM => CursorIcon::Text,
        Ct::CT_WAIT => CursorIcon::Wait,
        Ct::CT_HELP => CursorIcon::Help,
        Ct::CT_EASTRESIZE => CursorIcon::EResize,
        Ct::CT_NORTHRESIZE => CursorIcon::NResize,
        Ct::CT_NORTHEASTRESIZE => CursorIcon::NeResize,
        Ct::CT_NORTHWESTRESIZE => CursorIcon::NwResize,
        Ct::CT_SOUTHRESIZE => CursorIcon::SResize,
        Ct::CT_SOUTHEASTRESIZE => CursorIcon::SeResize,
        Ct::CT_SOUTHWESTRESIZE => CursorIcon::SwResize,
        Ct::CT_WESTRESIZE => CursorIcon::WResize,
        Ct::CT_NORTHSOUTHRESIZE => CursorIcon::NsResize,
        Ct::CT_EASTWESTRESIZE => CursorIcon::EwResize,
        Ct::CT_NORTHEASTSOUTHWESTRESIZE => CursorIcon::NeswResize,
        Ct::CT_NORTHWESTSOUTHEASTRESIZE => CursorIcon::NwseResize,
        Ct::CT_COLUMNRESIZE => CursorIcon::ColResize,
        Ct::CT_ROWRESIZE => CursorIcon::RowResize,
        Ct::CT_MOVE => CursorIcon::Move,
        Ct::CT_VERTICALTEXT => CursorIcon::VerticalText,
        Ct::CT_CELL => CursorIcon::Cell,
        Ct::CT_CONTEXTMENU => CursorIcon::ContextMenu,
        Ct::CT_ALIAS => CursorIcon::Alias,
        Ct::CT_PROGRESS => CursorIcon::Progress,
        Ct::CT_NODROP => CursorIcon::NoDrop,
        Ct::CT_COPY => CursorIcon::Copy,
        Ct::CT_NOTALLOWED => CursorIcon::NotAllowed,
        Ct::CT_ZOOMIN => CursorIcon::ZoomIn,
        Ct::CT_ZOOMOUT => CursorIcon::ZoomOut,
        Ct::CT_GRAB => CursorIcon::Grab,
        Ct::CT_GRABBING => CursorIcon::Grabbing,
        _ => CursorIcon::Default,
    }
}
