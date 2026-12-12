//! Native window events of the main window, forwarded to the offscreen browser. With a
//! windowless browser the app owns input: pointer, wheel, keys, focus, resize.
//!
//! The frontend matches keys on `KeyboardEvent.code`, which Chromium derives from the
//! native (X11) keycode, so every key event carries it; `windows_key_code` gives `keyCode`
//! and the DOM key for non-printable keys.

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use cef::sys::{cef_key_event_type_t as Kt, cef_mouse_button_type_t as Mbt};
use cef::ImplBrowserHost;
use raw_window_handle::RawWindowHandle;
use winit::event::{ElementState, KeyEvent, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::ActiveEventLoop;
use winit::keyboard::{KeyLocation, PhysicalKey};
use winit::window::Window;

use super::paint::with_host;
use super::{compositor, MAIN_WINDOW};

// cef_event_flags_t
const CAPS_LOCK_ON: u32 = 1 << 0;
const SHIFT_DOWN: u32 = 1 << 1;
const CONTROL_DOWN: u32 = 1 << 2;
const ALT_DOWN: u32 = 1 << 3;
const LEFT_MOUSE_BUTTON: u32 = 1 << 4;
const MIDDLE_MOUSE_BUTTON: u32 = 1 << 5;
const RIGHT_MOUSE_BUTTON: u32 = 1 << 6;
const COMMAND_DOWN: u32 = 1 << 7;
const IS_KEY_PAD: u32 = 1 << 9;
const IS_LEFT: u32 = 1 << 10;
const IS_RIGHT: u32 = 1 << 11;
const IS_REPEAT: u32 = 1 << 13;

/// Two presses of the same button within this time and distance make a double click.
const DOUBLE_CLICK_MS: u128 = 500;
const DOUBLE_CLICK_PX: i32 = 4;

/// Chromium's wheel delta per notch.
const WHEEL_DELTA: f64 = 120.0;

// A drag request travels through CEF and may arrive on a worker after button-up.
static LEFT_DOWN: AtomicBool = AtomicBool::new(false);

pub(super) fn left_down() -> bool {
    LEFT_DOWN.load(Ordering::Relaxed)
}

thread_local! {
    static WINDOW: RefCell<Option<Arc<dyn Window>>> = const { RefCell::new(None) };
    static MODIFIERS: Cell<u32> = const { Cell::new(0) };
    static BUTTONS: Cell<u32> = const { Cell::new(0) };
    static POINTER: Cell<(i32, i32)> = const { Cell::new((0, 0)) };
    static LAST_CLICK: Cell<Option<(Instant, u32, (i32, i32), i32)>> = const { Cell::new(None) };
}

/// Runs `f` with the main window (main thread), once its first event arrived.
pub(super) fn with_window(f: impl FnOnce(&dyn Window)) {
    WINDOW.with(|slot| {
        if let Some(window) = slot.borrow().as_ref() {
            f(window.as_ref());
        }
    });
}

/// The CEF runtime's native window event hook. Runs on the main thread before Tauri
/// handles the event.
pub fn on_window_event(
    label: &str,
    _event_loop: &dyn ActiveEventLoop,
    window: Arc<dyn Window>,
    event: &WindowEvent,
) {
    if label != MAIN_WINDOW {
        return;
    }
    if WINDOW.with(|slot| slot.borrow().is_none()) {
        start(&window);
    }
    match event {
        WindowEvent::SurfaceResized(size) => compositor::shared().resize(size.width, size.height),
        WindowEvent::Focused(focused) => {
            if !focused {
                LEFT_DOWN.store(false, Ordering::Relaxed);
                BUTTONS.set(0);
            }
            with_host(|host| host.set_focus(*focused as i32));
        }
        WindowEvent::ModifiersChanged(modifiers) => {
            let state = modifiers.state();
            let mut flags = MODIFIERS.get() & CAPS_LOCK_ON;
            for (down, flag) in [
                (state.shift_key(), SHIFT_DOWN),
                (state.control_key(), CONTROL_DOWN),
                (state.alt_key(), ALT_DOWN),
                (state.meta_key(), COMMAND_DOWN),
            ] {
                if down {
                    flags |= flag;
                }
            }
            MODIFIERS.set(flags);
        }
        WindowEvent::PointerMoved { position, .. } => {
            let event = mouse_event(&*window, position.x, position.y);
            with_host(|host| host.send_mouse_move_event(Some(&event), 0));
        }
        WindowEvent::PointerLeft { .. } => {
            let (x, y) = POINTER.get();
            let event = cef::MouseEvent { x, y, modifiers: MODIFIERS.get() | BUTTONS.get() };
            with_host(|host| host.send_mouse_move_event(Some(&event), 1));
        }
        WindowEvent::PointerButton { state, position, button, .. } => {
            let Some(button) = button.clone().mouse_button() else { return };
            let event = mouse_event(&*window, position.x, position.y);
            pointer_button(button, *state, event);
        }
        WindowEvent::MouseWheel { delta, .. } => {
            let (dx, dy) = match delta {
                MouseScrollDelta::LineDelta(x, y) => (*x as f64 * WHEEL_DELTA, *y as f64 * WHEEL_DELTA),
                MouseScrollDelta::PixelDelta(p) => (p.x, p.y),
                _ => return,
            };
            let (x, y) = POINTER.get();
            let event = cef::MouseEvent { x, y, modifiers: MODIFIERS.get() | BUTTONS.get() };
            // GTK forwards positive right/down deltas. CEF expects positive left/up.
            let (dx, dy) = (-dx.round() as i32, -dy.round() as i32);
            if dx != 0 || dy != 0 {
                with_host(|host| host.send_mouse_wheel_event(Some(&event), dx, dy));
            }
        }
        WindowEvent::KeyboardInput { event, .. } => keyboard_input(event),
        _ => {}
    }
}

/// First event of the main window: remember it and start the compositor in its X11 window.
fn start(window: &Arc<dyn Window>) {
    WINDOW.with(|slot| *slot.borrow_mut() = Some(window.clone()));
    let handle = window.rwh_06_window_handle().window_handle().map(|handle| handle.as_raw());
    match handle {
        Ok(RawWindowHandle::Xlib(handle)) => {
            let size = window.surface_size();
            compositor::start(handle.window as u64, (size.width, size.height));
        }
        other => crate::crash_log::log(
            "ERROR",
            &format!("video compositor needs an X11 window, got {other:?}"),
        ),
    }
}

fn mouse_event(window: &dyn Window, x: f64, y: f64) -> cef::MouseEvent {
    let scale = window.scale_factor();
    let (x, y) = ((x / scale).round() as i32, (y / scale).round() as i32);
    POINTER.set((x, y));
    cef::MouseEvent { x, y, modifiers: MODIFIERS.get() | BUTTONS.get() }
}

fn pointer_button(button: MouseButton, state: ElementState, mut event: cef::MouseEvent) {
    let pressed = state == ElementState::Pressed;
    let (kind, flag) = match button {
        MouseButton::Left => (Mbt::MBT_LEFT, LEFT_MOUSE_BUTTON),
        MouseButton::Middle => (Mbt::MBT_MIDDLE, MIDDLE_MOUSE_BUTTON),
        MouseButton::Right => (Mbt::MBT_RIGHT, RIGHT_MOUSE_BUTTON),
        // CEF's offscreen API only takes left/middle/right clicks. The side buttons become
        // the browser back/forward keys, which the app also handles.
        MouseButton::Back => return browser_nav_key(pressed, 0xA6, "BrowserBack"),
        MouseButton::Forward => return browser_nav_key(pressed, 0xA7, "BrowserForward"),
        _ => return,
    };
    if button == MouseButton::Left {
        LEFT_DOWN.store(pressed, Ordering::Relaxed);
    }
    let clicks = if pressed {
        let now = Instant::now();
        let position = (event.x, event.y);
        let clicks = match LAST_CLICK.get() {
            Some((at, last_flag, (lx, ly), count))
                if last_flag == flag
                    && now.duration_since(at).as_millis() < DOUBLE_CLICK_MS
                    && (lx - position.0).abs() <= DOUBLE_CLICK_PX
                    && (ly - position.1).abs() <= DOUBLE_CLICK_PX =>
            {
                count + 1
            }
            _ => 1,
        };
        LAST_CLICK.set(Some((now, flag, position, clicks)));
        BUTTONS.set(BUTTONS.get() | flag);
        clicks
    } else {
        BUTTONS.set(BUTTONS.get() & !flag);
        LAST_CLICK.get().map_or(1, |(_, _, _, count)| count)
    };
    event.modifiers = MODIFIERS.get() | BUTTONS.get();
    with_host(|host| host.send_mouse_click_event(Some(&event), kind.into(), (!pressed) as i32, clicks));
}

fn browser_nav_key(pressed: bool, windows_key_code: i32, code: &str) {
    let native = scancode_for(code).map_or(0, |scancode| scancode as i32 + 8);
    let kind = if pressed { Kt::KEYEVENT_RAWKEYDOWN } else { Kt::KEYEVENT_KEYUP };
    let event = key_event(kind, windows_key_code, native, 0, MODIFIERS.get());
    with_host(|host| host.send_key_event(Some(&event)));
}

fn keyboard_input(event: &KeyEvent) {
    let code = match event.physical_key {
        PhysicalKey::Code(code) => code.to_string(),
        _ => String::new(),
    };
    let native = winit_common::xkb::physicalkey_to_scancode(event.physical_key)
        .map_or(0, |scancode| scancode as i32 + 8);
    let windows_key_code = windows_key_code(&code);
    let text: Vec<u16> = event
        .text
        .as_ref()
        .map(|text| text.encode_utf16().collect())
        .unwrap_or_default();

    let mut flags = MODIFIERS.get();
    if code.starts_with("Numpad") {
        flags |= IS_KEY_PAD;
    }
    match event.location {
        KeyLocation::Left => flags |= IS_LEFT,
        KeyLocation::Right => flags |= IS_RIGHT,
        _ => {}
    }
    if event.repeat {
        flags |= IS_REPEAT;
    }

    let pressed = event.state == ElementState::Pressed;
    // The character also lets Chromium set `key` for printable keys.
    let character = text.first().copied().filter(|unit| *unit >= 0x20).unwrap_or(0);
    let kind = if pressed { Kt::KEYEVENT_RAWKEYDOWN } else { Kt::KEYEVENT_KEYUP };
    let key = key_event(kind, windows_key_code, native, character, flags);
    with_host(|host| {
        host.send_key_event(Some(&key));
        if !pressed {
            return;
        }
        // Text input. Enter types a carriage return; other control characters (Tab,
        // Backspace, Ctrl+letter) are handled by Chromium from the key events alone.
        let chars: Vec<u16> = if code == "Enter" || code == "NumpadEnter" {
            vec![0x0D]
        } else if flags & (CONTROL_DOWN | COMMAND_DOWN) != 0 {
            Vec::new()
        } else {
            text.iter().copied().filter(|unit| *unit >= 0x20 && *unit != 0x7F).collect()
        };
        for unit in chars {
            host.send_key_event(Some(&key_event(Kt::KEYEVENT_CHAR, windows_key_code, native, unit, flags)));
        }
    });
}

fn key_event(kind: Kt, windows_key_code: i32, native_key_code: i32, character: u16, modifiers: u32) -> cef::KeyEvent {
    cef::KeyEvent {
        size: std::mem::size_of::<cef::sys::_cef_key_event_t>(),
        type_: cef::KeyEventType::from(kind),
        modifiers,
        windows_key_code,
        native_key_code,
        is_system_key: 0,
        character,
        unmodified_character: character,
        focus_on_editable_field: 0,
    }
}

/// The evdev scancode of a key named by its W3C `code`.
fn scancode_for(code: &str) -> Option<u32> {
    let code: winit::keyboard::KeyCode = code.parse().ok()?;
    winit_common::xkb::physicalkey_to_scancode(PhysicalKey::Code(code))
}

/// Windows virtual-key code for a W3C `code` (physical key), as Chromium expects in
/// `windows_key_code`.
fn windows_key_code(code: &str) -> i32 {
    if let Some(letter) = code.strip_prefix("Key").filter(|rest| rest.len() == 1) {
        return letter.as_bytes()[0] as i32;
    }
    if let Some(digit) = code.strip_prefix("Digit").filter(|rest| rest.len() == 1) {
        return digit.as_bytes()[0] as i32;
    }
    if let Some(digit) = code.strip_prefix("Numpad").and_then(|rest| rest.parse::<i32>().ok()) {
        return 0x60 + digit;
    }
    if let Some(n) = code.strip_prefix('F').and_then(|rest| rest.parse::<i32>().ok()) {
        if (1..=24).contains(&n) {
            return 0x6F + n;
        }
    }
    match code {
        "Backspace" => 0x08,
        "Tab" => 0x09,
        "Enter" | "NumpadEnter" => 0x0D,
        "ShiftLeft" | "ShiftRight" => 0x10,
        "ControlLeft" | "ControlRight" => 0x11,
        "AltLeft" | "AltRight" => 0x12,
        "Pause" => 0x13,
        "CapsLock" => 0x14,
        "Escape" => 0x1B,
        "Space" => 0x20,
        "PageUp" => 0x21,
        "PageDown" => 0x22,
        "End" => 0x23,
        "Home" => 0x24,
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "PrintScreen" => 0x2C,
        "Insert" => 0x2D,
        "Delete" => 0x2E,
        "MetaLeft" => 0x5B,
        "MetaRight" => 0x5C,
        "ContextMenu" => 0x5D,
        "NumpadMultiply" => 0x6A,
        "NumpadAdd" => 0x6B,
        "NumpadSubtract" => 0x6D,
        "NumpadDecimal" => 0x6E,
        "NumpadDivide" => 0x6F,
        "NumLock" => 0x90,
        "ScrollLock" => 0x91,
        "BrowserBack" => 0xA6,
        "BrowserForward" => 0xA7,
        "AudioVolumeMute" => 0xAD,
        "AudioVolumeDown" => 0xAE,
        "AudioVolumeUp" => 0xAF,
        "MediaTrackNext" => 0xB0,
        "MediaTrackPrevious" => 0xB1,
        "MediaStop" => 0xB2,
        "MediaPlayPause" => 0xB3,
        "Semicolon" => 0xBA,
        "Equal" => 0xBB,
        "Comma" => 0xBC,
        "Minus" => 0xBD,
        "Period" => 0xBE,
        "Slash" => 0xBF,
        "Backquote" => 0xC0,
        "BracketLeft" => 0xDB,
        "Backslash" => 0xDC,
        "BracketRight" => 0xDD,
        "Quote" => 0xDE,
        "IntlBackslash" => 0xE2,
        _ => 0,
    }
}
