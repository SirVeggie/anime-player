//! Render thread: an X11 child window inside the app window, an EGL/OpenGL context on it,
//! libmpv's render API drawing the video, and CEF's offscreen paint blended on top.
//!
//! While a file plays the loop renders and swaps every vsync and mpv picks the frame
//! (`video-sync=display-resample`); otherwise it only redraws when the UI or the video
//! changes. It never calls mpv's client API.

use std::ffi::{c_char, c_void, CStr, CString};
use std::num::NonZeroU32;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use glow::HasContext;
use glutin::config::{ConfigTemplateBuilder, GlConfig};
use glutin::context::{ContextApi, ContextAttributesBuilder, GlProfile, NotCurrentGlContext, Version};
use glutin::display::{Display, DisplayApiPreference, GlDisplay};
use glutin::surface::{GlSurface, SurfaceAttributesBuilder, SwapInterval, WindowSurface};
use raw_window_handle::{RawDisplayHandle, RawWindowHandle, XlibDisplayHandle, XlibWindowHandle};
use x11_dl::xlib::Xlib;

use crate::mpv::render;

#[derive(Clone, Copy, Debug)]
pub struct DirtyRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl DirtyRect {
    fn union(self, other: DirtyRect) -> DirtyRect {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = (self.x + self.w).max(other.x + other.w);
        let y1 = (self.y + self.h).max(other.y + other.h);
        DirtyRect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    }
}

#[derive(Default)]
struct Frame {
    /// CEF's last paint, BGRA premultiplied, top row first.
    ui: Vec<u8>,
    ui_size: (i32, i32),
    ui_dirty: Option<DirtyRect>,
    /// Window surface size in physical pixels.
    size: (u32, u32),
    /// An mpv context waiting for its render context.
    attach: Option<usize>,
    /// Free the render context (mpv is about to be destroyed).
    detach: bool,
    /// A render context exists.
    mpv_live: bool,
    thread_running: bool,
    cursor_hidden: bool,
}

#[derive(Default)]
pub struct Shared {
    frame: Mutex<Frame>,
    cv: Condvar,
    playing: AtomicBool,
    /// mpv has a new frame or redraw for us. Atomic, not under `frame`: mpv calls the
    /// update callback from its own threads, including while the render context is being
    /// created or freed, so taking the lock there could deadlock.
    video_dirty: AtomicBool,
    /// Measured refresh rate in millihertz; 0 until known.
    display_fps_mhz: AtomicU64,
}

static SHARED: OnceLock<Shared> = OnceLock::new();

pub fn shared() -> &'static Shared {
    SHARED.get_or_init(Shared::default)
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Frame> {
        self.frame.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Called from CEF's paint callback with the full view buffer and its dirty rects.
    pub fn paint(&self, buffer: &[u8], width: i32, height: i32, rects: &[DirtyRect]) {
        let mut frame = self.lock();
        let full = DirtyRect { x: 0, y: 0, w: width, h: height };
        if frame.ui_size != (width, height) || frame.ui.len() != buffer.len() {
            frame.ui = buffer.to_vec();
            frame.ui_size = (width, height);
            frame.ui_dirty = Some(full);
        } else {
            let stride = width as usize * 4;
            let mut dirty = frame.ui_dirty;
            for rect in rects {
                let x0 = rect.x.clamp(0, width);
                let x1 = (rect.x + rect.w).clamp(0, width);
                for row in rect.y.clamp(0, height)..(rect.y + rect.h).clamp(0, height) {
                    let start = row as usize * stride + x0 as usize * 4;
                    let end = row as usize * stride + x1 as usize * 4;
                    frame.ui[start..end].copy_from_slice(&buffer[start..end]);
                }
                dirty = Some(dirty.map_or(*rect, |d| d.union(*rect)));
            }
            frame.ui_dirty = dirty;
        }
        self.cv.notify_all();
    }

    pub fn hide_cursor(&self, hidden: bool) {
        self.lock().cursor_hidden = hidden;
        self.cv.notify_all();
    }

    pub fn resize(&self, width: u32, height: u32) {
        self.lock().size = (width, height);
        self.cv.notify_all();
    }

    pub fn set_playing(&self, playing: bool) {
        if self.playing.swap(playing, Ordering::Relaxed) != playing {
            self.cv.notify_all();
        }
    }

    fn mark_video_dirty(&self) {
        self.video_dirty.store(true, Ordering::Release);
        // Never block here (see `video_dirty`). Taking the lock when it is free orders the
        // flag before the render thread's next check; otherwise it is busy and re-checks
        // before it waits. A missed wakeup costs at most one wait timeout.
        drop(self.frame.try_lock());
        self.cv.notify_all();
    }

    /// Hands mpv to the render thread and waits until its render context exists: mpv sets
    /// up its video output when a file loads, and without a render context by then it
    /// plays the file without video.
    pub fn attach_mpv(&self, ctx: *mut c_void) -> Result<(), String> {
        let mut frame = self.lock();
        if !frame.thread_running {
            return Err("Video compositor is unavailable".into());
        }
        frame.attach = Some(ctx as usize);
        self.cv.notify_all();
        // Keep the handle alive until the render thread has finished borrowing ctx.
        // Returning early here could race mpv_terminate_destroy against creation.
        while frame.thread_running && frame.attach.is_some() {
            frame = self.cv.wait(frame).unwrap_or_else(|e| e.into_inner());
        }
        if frame.mpv_live {
            Ok(())
        } else {
            Err("Could not initialize mpv video output".into())
        }
    }

    pub fn detach_mpv(&self) {
        let mut frame = self.lock();
        frame.attach = None;
        if !frame.mpv_live || !frame.thread_running {
            return;
        }
        frame.detach = true;
        self.cv.notify_all();
        while frame.mpv_live && frame.thread_running {
            frame = self.cv.wait(frame).unwrap_or_else(|e| e.into_inner());
        }
    }

    pub fn display_fps(&self) -> Option<f64> {
        match self.display_fps_mhz.load(Ordering::Relaxed) {
            0 => None,
            mhz => Some(mhz as f64 / 1000.0),
        }
    }
}

/// Starts the render thread for the app window `parent` (an X11 window id).
pub fn start(parent: u64, size: (u32, u32)) {
    let shared = shared();
    {
        let mut frame = shared.lock();
        frame.size = size;
        frame.thread_running = true;
    }
    let spawned = std::thread::Builder::new().name("video-compositor".into()).spawn(move || {
        if let Err(error) = run(parent) {
            crate::crash_log::log("ERROR", &format!("video compositor failed: {error}"));
        }
        let mut frame = shared.lock();
        frame.thread_running = false;
        frame.mpv_live = false;
        shared.cv.notify_all();
    });
    if let Err(error) = spawned {
        crate::crash_log::log("ERROR", &format!("video compositor thread failed to start: {error}"));
        shared.lock().thread_running = false;
    }
}

unsafe extern "C" fn on_mpv_update(_ctx: *mut c_void) {
    shared().mark_video_dirty();
}

unsafe extern "C" fn get_proc_address(ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    let display = unsafe { &*(ctx as *const Display) };
    display.get_proc_address(unsafe { CStr::from_ptr(name) }) as *mut c_void
}

const VERT: &str = r#"#version 330 core
out vec2 uv;
void main() {
    vec2 pos = vec2((gl_VertexID & 1) * 2.0 - 1.0, (gl_VertexID >> 1) * 2.0 - 1.0);
    uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
    gl_Position = vec4(pos, 0.0, 1.0);
}"#;

const FRAG: &str = r#"#version 330 core
in vec2 uv;
out vec4 color;
uniform sampler2D ui;
void main() { color = texture(ui, uv); }"#;

/// mpv's render context, owned by the render thread.
struct MpvRender {
    ctx: *mut c_void,
}

impl MpvRender {
    /// Creates the render context on the current GL context.
    fn create(mpv: *mut c_void, display: &Display, x11_display: *mut c_void) -> Result<Self, String> {
        let api = CString::new("opengl").unwrap();
        let mut init = render::OpenGlInitParams {
            get_proc_address,
            get_proc_address_ctx: display as *const Display as *mut c_void,
        };
        let mut advanced: i32 = 1;
        let mut params = [
            render::RenderParam { kind: render::PARAM_API_TYPE, data: api.as_ptr() as *mut c_void },
            render::RenderParam {
                kind: render::PARAM_OPENGL_INIT_PARAMS,
                data: &mut init as *mut _ as *mut c_void,
            },
            render::RenderParam { kind: render::PARAM_X11_DISPLAY, data: x11_display },
            render::RenderParam {
                kind: render::PARAM_ADVANCED_CONTROL,
                data: &mut advanced as *mut _ as *mut c_void,
            },
            render::RenderParam { kind: render::PARAM_INVALID, data: std::ptr::null_mut() },
        ];
        let mut ctx: *mut c_void = std::ptr::null_mut();
        let rc = unsafe { render::mpv_render_context_create(&mut ctx, mpv, params.as_mut_ptr()) };
        if rc < 0 || ctx.is_null() {
            return Err(format!("mpv_render_context_create failed: {rc}"));
        }
        unsafe {
            render::mpv_render_context_set_update_callback(ctx, Some(on_mpv_update), std::ptr::null_mut())
        };
        Ok(Self { ctx })
    }

    fn update(&self) -> u64 {
        unsafe { render::mpv_render_context_update(self.ctx) }
    }

    fn render(&self, width: u32, height: u32) {
        let mut fbo = render::OpenGlFbo { fbo: 0, w: width as i32, h: height as i32, internal_format: 0 };
        let mut flip: i32 = 1;
        // Paced by vsync-blocking swaps instead: never wait inside mpv.
        let mut block: i32 = 0;
        let mut params = [
            render::RenderParam { kind: render::PARAM_OPENGL_FBO, data: &mut fbo as *mut _ as *mut c_void },
            render::RenderParam { kind: render::PARAM_FLIP_Y, data: &mut flip as *mut _ as *mut c_void },
            render::RenderParam {
                kind: render::PARAM_BLOCK_FOR_TARGET_TIME,
                data: &mut block as *mut _ as *mut c_void,
            },
            render::RenderParam { kind: render::PARAM_INVALID, data: std::ptr::null_mut() },
        ];
        unsafe { render::mpv_render_context_render(self.ctx, params.as_mut_ptr()) };
    }

    fn report_swap(&self) {
        unsafe { render::mpv_render_context_report_swap(self.ctx) };
    }
}

impl Drop for MpvRender {
    fn drop(&mut self) {
        unsafe {
            render::mpv_render_context_set_update_callback(self.ctx, None, std::ptr::null_mut());
            render::mpv_render_context_free(self.ctx);
        }
    }
}

fn run(parent: u64) -> Result<(), String> {
    let shared = shared();
    // Our own X connection: GTK's Display* belongs to the main thread.
    let xlib = Xlib::open().map_err(|e| e.to_string())?;
    let dpy = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
    if dpy.is_null() {
        return Err("XOpenDisplay failed".into());
    }
    let screen = unsafe { (xlib.XDefaultScreen)(dpy) };
    let (mut w, mut h) = shared.lock().size;
    let child = unsafe { (xlib.XCreateSimpleWindow)(dpy, parent, 0, 0, w.max(1), h.max(1), 0, 0, 0) };
    // No input selected on the child: X passes pointer and key events on to the GTK parent.
    unsafe {
        (xlib.XMapWindow)(dpy, child);
        (xlib.XFlush)(dpy);
    }
    let mut attrs: x11_dl::xlib::XWindowAttributes = unsafe { std::mem::zeroed() };
    unsafe { (xlib.XGetWindowAttributes)(dpy, child, &mut attrs) };

    let raw_display = RawDisplayHandle::Xlib(XlibDisplayHandle::new(NonNull::new(dpy.cast()), screen));
    let raw_window = RawWindowHandle::Xlib(XlibWindowHandle::new(child));
    let display = unsafe { Display::new(raw_display, DisplayApiPreference::Egl) }.map_err(|e| e.to_string())?;
    let configs: Vec<_> = unsafe { display.find_configs(ConfigTemplateBuilder::new().build()) }
        .map_err(|e| e.to_string())?
        .collect();
    let wants_alpha = attrs.depth == 32;
    let surface_attrs = SurfaceAttributesBuilder::<WindowSurface>::new().build(
        raw_window,
        NonZeroU32::new(w.max(1)).unwrap(),
        NonZeroU32::new(h.max(1)).unwrap(),
    );
    // EGL takes the config whose native visual matches the window; try the likely ones first.
    let mut ordered: Vec<_> = configs.iter().filter(|c| (c.alpha_size() == 8) == wants_alpha).collect();
    ordered.extend(configs.iter().filter(|c| (c.alpha_size() == 8) != wants_alpha));
    let (config, surface) = ordered
        .into_iter()
        .find_map(|config| {
            unsafe { display.create_window_surface(config, &surface_attrs) }
                .ok()
                .map(|surface| (config.clone(), surface))
        })
        .ok_or("no EGL config fits the video window")?;
    let context_attrs = ContextAttributesBuilder::new()
        .with_context_api(ContextApi::OpenGl(Some(Version::new(3, 3))))
        .with_profile(GlProfile::Core)
        .build(Some(raw_window));
    let context = unsafe { display.create_context(&config, &context_attrs) }
        .map_err(|e| e.to_string())?
        .make_current(&surface)
        .map_err(|e| e.to_string())?;
    let _ = surface.set_swap_interval(&context, SwapInterval::Wait(NonZeroU32::new(1).unwrap()));
    let gl = unsafe { glow::Context::from_loader_function_cstr(|s| display.get_proc_address(s)) };
    crate::crash_log::log(
        "INFO",
        &format!(
            "video compositor: {} / {}, window depth {}",
            unsafe { gl.get_parameter_string(glow::RENDERER) },
            unsafe { gl.get_parameter_string(glow::VERSION) },
            attrs.depth
        ),
    );

    let (program, texture, vao) = unsafe {
        let program = gl.create_program()?;
        for (kind, src) in [(glow::VERTEX_SHADER, VERT), (glow::FRAGMENT_SHADER, FRAG)] {
            let shader = gl.create_shader(kind)?;
            gl.shader_source(shader, src);
            gl.compile_shader(shader);
            if !gl.get_shader_compile_status(shader) {
                return Err(gl.get_shader_info_log(shader));
            }
            gl.attach_shader(program, shader);
        }
        gl.link_program(program);
        if !gl.get_program_link_status(program) {
            return Err(gl.get_program_info_log(program));
        }
        let texture = gl.create_texture()?;
        gl.bind_texture(glow::TEXTURE_2D, Some(texture));
        gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MIN_FILTER, glow::LINEAR as i32);
        gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MAG_FILTER, glow::LINEAR as i32);
        gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_WRAP_S, glow::CLAMP_TO_EDGE as i32);
        gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_WRAP_T, glow::CLAMP_TO_EDGE as i32);
        (program, texture, gl.create_vertex_array()?)
    };

    let mut mpv: Option<MpvRender> = None;
    let mut tex_size = (0, 0);
    let mut have_ui = false;
    let mut vsync = VsyncMeter::default();
    let mut stats = Stats::new();
    // GTK may reset its own cursor when CEF has no pointer movement. Override it
    // only on our video child, then inherit GTK's cursor again on reveal.
    let blank = unsafe {
        let mask = (xlib.XCreateBitmapFromData)(dpy, child, [0i8].as_ptr(), 1, 1);
        let mut color = std::mem::zeroed();
        let cursor = (xlib.XCreatePixmapCursor)(dpy, mask, mask, &mut color, &mut color, 0, 0);
        (xlib.XFreePixmap)(dpy, mask);
        cursor
    };
    let mut cursor_hidden = false;
    let mut guard = shared.lock();
    loop {
        while !(shared.video_dirty.load(Ordering::Acquire)
            || guard.cursor_hidden != cursor_hidden
            || guard.ui_dirty.is_some()
            || guard.size != (w, h)
            || guard.attach.is_some()
            || guard.detach
            || (shared.playing.load(Ordering::Relaxed) && mpv.is_some()))
        {
            let (next, timeout) = shared
                .cv
                .wait_timeout(guard, Duration::from_millis(250))
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            if timeout.timed_out() {
                break;
            }
        }
        if cursor_hidden != guard.cursor_hidden {
            cursor_hidden = guard.cursor_hidden;
            unsafe {
                (xlib.XDefineCursor)(dpy, child, if cursor_hidden { blank } else { 0 });
                (xlib.XFlush)(dpy);
            }
        }
        let mut changed = false;
        // Creating or freeing mpv's render context waits on mpv's threads, which call back
        // into `mark_video_dirty`: do it without the lock.
        let detach = std::mem::take(&mut guard.detach);
        // The request stays set until the context exists, which `attach_mpv` waits for.
        let attach = guard.attach;
        if detach || attach.is_some() {
            drop(guard);
            mpv = None;
            if let Some(ctx) = attach {
                match MpvRender::create(ctx as *mut c_void, &display, dpy.cast()) {
                    Ok(render) => mpv = Some(render),
                    Err(error) => crate::crash_log::log("ERROR", &format!("video compositor: {error}")),
                }
            }
            guard = shared.lock();
            guard.attach = None;
            guard.mpv_live = mpv.is_some();
            shared.cv.notify_all();
            changed = true;
        }
        if guard.size != (w, h) {
            (w, h) = guard.size;
            unsafe {
                (xlib.XResizeWindow)(dpy, child, w.max(1), h.max(1));
                (xlib.XFlush)(dpy);
            }
            surface.resize(&context, NonZeroU32::new(w.max(1)).unwrap(), NonZeroU32::new(h.max(1)).unwrap());
            changed = true;
        }
        let video_dirty = shared.video_dirty.swap(false, Ordering::AcqRel);
        if let Some(rect) = guard.ui_dirty.take() {
            let (uw, uh) = guard.ui_size;
            unsafe {
                gl.bind_texture(glow::TEXTURE_2D, Some(texture));
                if tex_size != (uw, uh) {
                    gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, 0);
                    gl.tex_image_2d(
                        glow::TEXTURE_2D, 0, glow::RGBA8 as i32, uw, uh, 0, glow::BGRA, glow::UNSIGNED_BYTE,
                        glow::PixelUnpackData::Slice(Some(&guard.ui)),
                    );
                    tex_size = (uw, uh);
                    stats.upload_bytes += guard.ui.len() as u64;
                } else {
                    let x = rect.x.clamp(0, uw);
                    let y = rect.y.clamp(0, uh);
                    let rw = (rect.x + rect.w).clamp(0, uw) - x;
                    let rh = (rect.y + rect.h).clamp(0, uh) - y;
                    if rw > 0 && rh > 0 {
                        let offset = (y as usize * uw as usize + x as usize) * 4;
                        gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, uw);
                        gl.tex_sub_image_2d(
                            glow::TEXTURE_2D, 0, x, y, rw, rh, glow::BGRA, glow::UNSIGNED_BYTE,
                            glow::PixelUnpackData::Slice(Some(&guard.ui[offset..])),
                        );
                        gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, 0);
                        stats.upload_bytes += (rw * rh * 4) as u64;
                    }
                }
            }
            have_ui = true;
            changed = true;
        }
        drop(guard);

        let playing = shared.playing.load(Ordering::Relaxed) && mpv.is_some();
        let new_frame = match &mpv {
            Some(render) if video_dirty || playing => render.update() & render::UPDATE_FRAME != 0,
            _ => false,
        };
        if playing || new_frame || changed {
            let started = Instant::now();
            unsafe {
                gl.bind_framebuffer(glow::FRAMEBUFFER, None);
                gl.viewport(0, 0, w as i32, h as i32);
                gl.clear_color(0.0, 0.0, 0.0, 1.0);
                gl.clear(glow::COLOR_BUFFER_BIT);
            }
            if let Some(render) = &mpv {
                render.render(w, h);
            }
            unsafe {
                if have_ui {
                    gl.bind_framebuffer(glow::FRAMEBUFFER, None);
                    gl.viewport(0, 0, w as i32, h as i32);
                    gl.enable(glow::BLEND);
                    gl.blend_func_separate(glow::ONE, glow::ONE_MINUS_SRC_ALPHA, glow::ZERO, glow::ONE);
                    gl.use_program(Some(program));
                    gl.bind_vertex_array(Some(vao));
                    gl.active_texture(glow::TEXTURE0);
                    gl.bind_texture(glow::TEXTURE_2D, Some(texture));
                    gl.draw_arrays(glow::TRIANGLE_STRIP, 0, 4);
                    gl.disable(glow::BLEND);
                }
                // The window has an alpha channel and mpv leaves it below 1, which the
                // desktop compositor would show through. Force it opaque.
                gl.color_mask(false, false, false, true);
                gl.clear_color(0.0, 0.0, 0.0, 1.0);
                gl.clear(glow::COLOR_BUFFER_BIT);
                gl.color_mask(true, true, true, true);
            }
            let drawn = Instant::now();
            surface.swap_buffers(&context).map_err(|e| e.to_string())?;
            if let Some(render) = &mpv {
                render.report_swap();
            }
            if let Some(fps) = vsync.swapped(playing) {
                shared.display_fps_mhz.store((fps * 1000.0).round() as u64, Ordering::Relaxed);
            }
            stats.presents += 1;
            stats.video_frames += new_frame as u64;
            stats.record_ms((drawn - started).as_secs_f64() * 1000.0);
        }
        stats.maybe_print(shared);
        guard = shared.lock();
    }
}

/// Measures the swap interval while playing (every frame swapped back to back, paced by
/// vsync) and turns its median into a refresh rate.
#[derive(Default)]
struct VsyncMeter {
    last: Option<Instant>,
    samples: Vec<f64>,
}

impl VsyncMeter {
    fn swapped(&mut self, continuous: bool) -> Option<f64> {
        let now = Instant::now();
        let last = self.last.replace(now);
        if !continuous {
            self.last = None;
            return None;
        }
        let dt = now.duration_since(last?).as_secs_f64();
        self.samples.push(dt);
        if self.samples.len() < 240 {
            return None;
        }
        self.samples.sort_by(|a, b| a.total_cmp(b));
        let median = self.samples[self.samples.len() / 2];
        self.samples.clear();
        let fps = 1.0 / median;
        (20.0..500.0).contains(&fps).then_some(fps)
    }
}

/// Render-thread counters, printed every 5 s when ANIME_PLAYER_VIDEO_STATS=1.
struct Stats {
    enabled: bool,
    since: Instant,
    presents: u64,
    video_frames: u64,
    upload_bytes: u64,
    ms_sum: f64,
    ms_max: f64,
}

impl Stats {
    fn new() -> Self {
        Self {
            enabled: std::env::var("ANIME_PLAYER_VIDEO_STATS").as_deref() == Ok("1"),
            since: Instant::now(),
            presents: 0,
            video_frames: 0,
            upload_bytes: 0,
            ms_sum: 0.0,
            ms_max: 0.0,
        }
    }

    fn record_ms(&mut self, ms: f64) {
        self.ms_sum += ms;
        self.ms_max = self.ms_max.max(ms);
    }

    fn maybe_print(&mut self, shared: &Shared) {
        let secs = self.since.elapsed().as_secs_f64();
        if !self.enabled || secs < 5.0 {
            return;
        }
        println!(
            "[video] presents/s {:.1} · new frames/s {:.1} · UI upload {:.1} MB/s · draw ms avg {:.2} max {:.2} · display fps {}",
            self.presents as f64 / secs,
            self.video_frames as f64 / secs,
            self.upload_bytes as f64 / secs / 1e6,
            self.ms_sum / self.presents.max(1) as f64,
            self.ms_max,
            shared.display_fps().map_or("-".to_string(), |fps| format!("{fps:.3}")),
        );
        *self = Self::new();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_callback_does_not_wait_for_paint_lock() {
        let shared = Shared::default();
        let _painting = shared.lock();
        shared.mark_video_dirty();
        assert!(shared.video_dirty.load(Ordering::Acquire));
    }

    #[test]
    fn attach_requires_a_live_render_context() {
        let shared = Shared::default();
        let ctx = std::ptr::dangling_mut::<c_void>();
        assert!(shared.attach_mpv(ctx).is_err());
        shared.lock().thread_running = true;
        for success in [false, true] {
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    let mut frame = shared.cv.wait_while(shared.lock(), |f| f.attach.is_none()).unwrap();
                    frame.attach = None;
                    frame.mpv_live = success;
                    shared.cv.notify_all();
                    if success {
                        frame = shared.cv.wait_while(frame, |f| !f.detach).unwrap();
                        frame.mpv_live = false;
                        shared.cv.notify_all();
                    }
                });
                assert_eq!(shared.attach_mpv(ctx).is_ok(), success);
                shared.detach_mpv();
                assert!(!shared.lock().mpv_live);
            });
        }
    }
}
