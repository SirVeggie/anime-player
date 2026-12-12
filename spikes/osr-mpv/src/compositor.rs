//! Render thread: an X11 child window inside the app window, an EGL/OpenGL
//! context on it, libmpv's render API drawing the video, and CEF's offscreen
//! paint buffer blended on top.

use std::ffi::{c_char, c_void, CStr, CString};
use std::num::NonZeroU32;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use glow::HasContext;
use glutin::config::{ConfigTemplateBuilder, GlConfig};
use glutin::context::{ContextApi, ContextAttributesBuilder, GlProfile, NotCurrentGlContext, Version};
use glutin::display::{Display, DisplayApiPreference, GlDisplay};
use glutin::surface::{GlSurface, SurfaceAttributesBuilder, SwapInterval, WindowSurface};
use raw_window_handle::{RawDisplayHandle, RawWindowHandle, XlibDisplayHandle, XlibWindowHandle};
use x11_dl::xlib::Xlib;

use crate::mpv::{self, Mpv};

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
pub struct Frame {
    /// CEF's last paint, BGRA premultiplied, top row first.
    pub ui: Vec<u8>,
    pub ui_size: (i32, i32),
    pub ui_dirty: Option<DirtyRect>,
    pub video_dirty: bool,
    /// Window surface size in physical pixels.
    pub size: (u32, u32),
    pub quit: bool,
}

#[derive(Default)]
pub struct Stats {
    pub text: String,
    pub time: f64,
    pub percent: f64,
}

#[derive(Default)]
pub struct Shared {
    pub frame: Mutex<Frame>,
    pub cv: Condvar,
    pub stats: Mutex<Stats>,
    pub ui_paints: std::sync::atomic::AtomicU64,
    /// mpv is playing (from the poller); the render loop renders every vsync while set.
    pub playing: AtomicBool,
    /// The render thread's counters, for the poller's stats text.
    pub render_line: Mutex<String>,
}

impl Shared {
    /// Called from CEF's paint callback with the full view buffer and its dirty rects.
    pub fn paint(&self, buffer: &[u8], width: i32, height: i32, rects: &[DirtyRect]) {
        let mut frame = self.frame.lock().unwrap();
        let full = DirtyRect { x: 0, y: 0, w: width, h: height };
        if frame.ui_size != (width, height) || frame.ui.len() != buffer.len() {
            frame.ui = buffer.to_vec();
            frame.ui_size = (width, height);
            frame.ui_dirty = Some(full);
        } else {
            let stride = width as usize * 4;
            let mut dirty = frame.ui_dirty;
            for rect in rects {
                for row in rect.y..rect.y + rect.h {
                    let start = row as usize * stride + rect.x as usize * 4;
                    let end = start + rect.w as usize * 4;
                    frame.ui[start..end].copy_from_slice(&buffer[start..end]);
                }
                dirty = Some(dirty.map_or(*rect, |d| d.union(*rect)));
            }
            frame.ui_dirty = dirty;
        }
        self.ui_paints.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.cv.notify_one();
    }

    pub fn resize(&self, width: u32, height: u32) {
        self.frame.lock().unwrap().size = (width, height);
        self.cv.notify_one();
    }
}

unsafe extern "C" fn on_mpv_update(ctx: *mut c_void) {
    let shared = unsafe { &*(ctx as *const Shared) };
    shared.frame.lock().unwrap().video_dirty = true;
    shared.cv.notify_one();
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

pub fn spawn(parent: u64, size: (u32, u32), shared: Arc<Shared>, file: String, on_mpv: impl FnOnce(Mpv) + Send + 'static) {
    shared.resize(size.0, size.1);
    std::thread::Builder::new()
        .name("compositor".into())
        .spawn(move || {
            if let Err(e) = run(parent, shared, file, on_mpv) {
                eprintln!("[spike] compositor failed: {e}");
            }
        })
        .unwrap();
}

fn run(parent: u64, shared: Arc<Shared>, file: String, on_mpv: impl FnOnce(Mpv)) -> Result<(), String> {
    // Our own X connection: GTK's Display* belongs to the main thread.
    let xlib = Xlib::open().map_err(|e| e.to_string())?;
    let dpy = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
    if dpy.is_null() {
        return Err("XOpenDisplay failed".into());
    }
    let screen = unsafe { (xlib.XDefaultScreen)(dpy) };
    let (mut w, mut h) = shared.frame.lock().unwrap().size;
    let child = unsafe { (xlib.XCreateSimpleWindow)(dpy, parent, 0, 0, w.max(1), h.max(1), 0, 0, 0) };
    // No input selected on the child: X propagates pointer and key events to the GTK parent.
    unsafe {
        (xlib.XMapWindow)(dpy, child);
        (xlib.XFlush)(dpy);
    }
    let mut attrs: x11_dl::xlib::XWindowAttributes = unsafe { std::mem::zeroed() };
    unsafe { (xlib.XGetWindowAttributes)(dpy, child, &mut attrs) };
    eprintln!("[spike] child window 0x{child:x} in 0x{parent:x}, depth {}", attrs.depth);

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
    let mut picked = None;
    for config in ordered {
        if let Ok(surface) = unsafe { display.create_window_surface(config, &surface_attrs) } {
            picked = Some((config.clone(), surface));
            break;
        }
    }
    let (config, surface) = picked.ok_or("no EGL config fits the child window")?;
    let context_attrs = ContextAttributesBuilder::new()
        .with_context_api(ContextApi::OpenGl(Some(Version::new(3, 3))))
        .with_profile(GlProfile::Core)
        .build(Some(raw_window));
    let context = unsafe { display.create_context(&config, &context_attrs) }
        .map_err(|e| e.to_string())?
        .make_current(&surface)
        .map_err(|e| e.to_string())?;
    let vsync = std::env::var("SPIKE_VSYNC").map(|v| v != "0").unwrap_or(true);
    let _ = surface.set_swap_interval(
        &context,
        if vsync { SwapInterval::Wait(NonZeroU32::new(1).unwrap()) } else { SwapInterval::DontWait },
    );
    let gl = unsafe { glow::Context::from_loader_function_cstr(|s| display.get_proc_address(s)) };
    eprintln!(
        "[spike] GL: {} / {}",
        unsafe { gl.get_parameter_string(glow::RENDERER) },
        unsafe { gl.get_parameter_string(glow::VERSION) }
    );

    // mpv with the render API.
    let player = Mpv::create()?;
    player.set_option("vo", "libmpv")?;
    player.set_option("hwdec", &std::env::var("SPIKE_HWDEC").unwrap_or_else(|_| "auto-safe".into()))?;
    player.set_option("keep-open", "yes")?;
    player.set_option("terminal", "yes")?;
    player.set_option("msg-level", "all=warn,cplayer=info")?;
    player.set_option("ao", "pipewire,pulse,alsa")?;
    player.set_option("audio-client-name", "OSR mpv spike")?;
    // Muted by default so test runs don't play over the desktop; SPIKE_MUTE=0 for sound.
    player.set_option("mute", if std::env::var("SPIKE_MUTE").as_deref() == Ok("0") { "no" } else { "yes" })?;
    // Display-driven: we render and swap every vsync while playing, mpv picks the frame.
    let display_sync = std::env::var("SPIKE_VIDEO_SYNC").unwrap_or_else(|_| "display-resample".into());
    player.set_option("video-sync", &display_sync)?;
    player.set_option("display-fps-override", &std::env::var("SPIKE_DISPLAY_FPS").unwrap_or_else(|_| "119.88".into()))?;
    let paced_by_vsync = display_sync.starts_with("display");
    player.set_option("video-margin-ratio-left", "0")?;
    player.initialize()?;

    let api = CString::new("opengl").unwrap();
    let mut init = mpv::OpenGlInitParams {
        get_proc_address,
        get_proc_address_ctx: &display as *const Display as *mut c_void,
    };
    let mut advanced: i32 = 1;
    let mut params = [
        mpv::RenderParam { kind: mpv::PARAM_API_TYPE, data: api.as_ptr() as *mut c_void },
        mpv::RenderParam { kind: mpv::PARAM_OPENGL_INIT_PARAMS, data: &mut init as *mut _ as *mut c_void },
        mpv::RenderParam { kind: mpv::PARAM_X11_DISPLAY, data: dpy.cast() },
        mpv::RenderParam { kind: mpv::PARAM_ADVANCED_CONTROL, data: &mut advanced as *mut _ as *mut c_void },
        mpv::RenderParam { kind: mpv::PARAM_INVALID, data: std::ptr::null_mut() },
    ];
    let mut render_ctx: *mut c_void = std::ptr::null_mut();
    let rc = unsafe { mpv::mpv_render_context_create(&mut render_ctx, player.0, params.as_mut_ptr()) };
    if rc < 0 {
        return Err(format!("mpv_render_context_create: {rc}"));
    }
    unsafe {
        mpv::mpv_render_context_set_update_callback(
            render_ctx,
            Some(on_mpv_update),
            Arc::as_ptr(&shared) as *mut c_void,
        )
    };
    player.command(&["loadfile", &file])?;
    spawn_poller(shared.clone(), player);
    on_mpv(player);

    // UI quad.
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

    let mut tex_size = (0, 0);
    let mut have_ui = false;
    let mut window_stats = WindowStats::new();
    let mut playing = false;
    let mut guard = shared.frame.lock().unwrap();
    loop {
        // While playing in display-sync mode the vsync-blocking swap paces the loop.
        while !(playing || guard.video_dirty || guard.ui_dirty.is_some() || guard.size != (w, h) || guard.quit) {
            let (next, timeout) = shared.cv.wait_timeout(guard, Duration::from_millis(250)).unwrap();
            guard = next;
            if timeout.timed_out() {
                break;
            }
        }
        if guard.quit {
            break;
        }
        let started = Instant::now();
        let resized = guard.size != (w, h);
        if resized {
            (w, h) = guard.size;
            unsafe {
                (xlib.XResizeWindow)(dpy, child, w.max(1), h.max(1));
                (xlib.XFlush)(dpy);
            }
            surface.resize(&context, NonZeroU32::new(w.max(1)).unwrap(), NonZeroU32::new(h.max(1)).unwrap());
        }
        let video_dirty = std::mem::take(&mut guard.video_dirty);
        let mut ui_changed = false;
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
                    window_stats.upload_bytes += guard.ui.len() as u64;
                } else {
                    let offset = (rect.y as usize * uw as usize + rect.x as usize) * 4;
                    gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, uw);
                    gl.tex_sub_image_2d(
                        glow::TEXTURE_2D, 0, rect.x, rect.y, rect.w, rect.h, glow::BGRA, glow::UNSIGNED_BYTE,
                        glow::PixelUnpackData::Slice(Some(&guard.ui[offset..])),
                    );
                    gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, 0);
                    window_stats.upload_bytes += (rect.w * rect.h * 4) as u64;
                }
            }
            have_ui = true;
            ui_changed = true;
        }
        drop(guard);

        playing = paced_by_vsync && shared.playing.load(Ordering::Relaxed);
        let flags = if video_dirty || playing { unsafe { mpv::mpv_render_context_update(render_ctx) } } else { 0 };
        let new_frame = flags & mpv::UPDATE_FRAME != 0;
        if playing || new_frame || ui_changed || resized {
            let upload_done = Instant::now();
            let mut fbo = mpv::OpenGlFbo { fbo: 0, w: w as i32, h: h as i32, internal_format: 0 };
            let mut flip: i32 = 1;
            // Only wait for the frame's display time when presenting a new video frame;
            // UI-only redraws re-render the current frame at once.
            let mut block: i32 = (new_frame && !paced_by_vsync) as i32;
            let mut render_params = [
                mpv::RenderParam { kind: mpv::PARAM_OPENGL_FBO, data: &mut fbo as *mut _ as *mut c_void },
                mpv::RenderParam { kind: mpv::PARAM_FLIP_Y, data: &mut flip as *mut _ as *mut c_void },
                mpv::RenderParam { kind: mpv::PARAM_BLOCK_FOR_TARGET_TIME, data: &mut block as *mut _ as *mut c_void },
                mpv::RenderParam { kind: mpv::PARAM_INVALID, data: std::ptr::null_mut() },
            ];
            unsafe {
                gl.viewport(0, 0, w as i32, h as i32);
                gl.clear_color(0.0, 0.0, 0.0, 1.0);
                gl.clear(glow::COLOR_BUFFER_BIT);
                mpv::mpv_render_context_render(render_ctx, render_params.as_mut_ptr());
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
                // The window has an alpha channel; mpv leaves it below 1, which the compositor
                // would show through. Force it opaque.
                gl.bind_framebuffer(glow::FRAMEBUFFER, None);
                gl.color_mask(false, false, false, true);
                gl.clear_color(0.0, 0.0, 0.0, 1.0);
                gl.clear(glow::COLOR_BUFFER_BIT);
                gl.color_mask(true, true, true, true);
            }
            let rendered = Instant::now();
            surface.swap_buffers(&context).map_err(|e| e.to_string())?;
            unsafe { mpv::mpv_render_context_report_swap(render_ctx) };
            window_stats.presents += 1;
            window_stats.video_frames += new_frame as u64;
            window_stats.record_ms((rendered - started).as_secs_f64() * 1000.0, (rendered - upload_done).as_secs_f64() * 1000.0);
        }
        window_stats.maybe_publish(&shared);
        guard = shared.frame.lock().unwrap();
    }
    Ok(())
}

struct WindowStats {
    since: Instant,
    presents: u64,
    video_frames: u64,
    upload_bytes: u64,
    cpu_ms_sum: f64,
    cpu_ms_max: f64,
    render_ms_sum: f64,
    last_ui_paints: u64,
}

impl WindowStats {
    fn new() -> Self {
        Self {
            since: Instant::now(),
            presents: 0,
            video_frames: 0,
            upload_bytes: 0,
            cpu_ms_sum: 0.0,
            cpu_ms_max: 0.0,
            render_ms_sum: 0.0,
            last_ui_paints: 0,
        }
    }

    fn record_ms(&mut self, cpu: f64, render: f64) {
        self.cpu_ms_sum += cpu;
        self.cpu_ms_max = self.cpu_ms_max.max(cpu);
        self.render_ms_sum += render;
    }

    /// Publishes the render thread's own counters. No mpv client calls here: the render
    /// thread must never wait on the mpv core, or VO setup deadlocks.
    fn maybe_publish(&mut self, shared: &Shared) {
        let secs = self.since.elapsed().as_secs_f64();
        if secs < 1.0 {
            return;
        }
        let paints = shared.ui_paints.load(Ordering::Relaxed);
        let n = self.presents.max(1) as f64;
        *shared.render_line.lock().unwrap() = format!(
            "presents/s   {:.1}\nvideo fr/s   {:.1}\nUI paints/s  {:.1}  upload {:.1} MB/s\nframe ms     avg {:.2}  max {:.2}  (mpv+ui draw {:.2})",
            self.presents as f64 / secs,
            self.video_frames as f64 / secs,
            (paints - self.last_ui_paints) as f64 / secs,
            self.upload_bytes as f64 / secs / 1e6,
            self.cpu_ms_sum / n,
            self.cpu_ms_max,
            self.render_ms_sum / n,
        );
        *self = Self { last_ui_paints: paints, ..Self::new() };
    }
}

/// Reads mpv state off the render thread: the pause flag the render loop paces by, and the stats.
fn spawn_poller(shared: Arc<Shared>, player: Mpv) {
    std::thread::Builder::new()
        .name("mpv-poll".into())
        .spawn(move || {
            let mut tick = 0u64;
            loop {
                let playing = player.get("pause").as_deref() == Some("no");
                if shared.playing.swap(playing, Ordering::Relaxed) != playing {
                    shared.cv.notify_one();
                }
                if tick % 4 == 0 {
                    let get = |name: &str| player.get(name).unwrap_or_else(|| "-".into());
                    let text = format!(
                        "{}\nsource fps   {} · display {}\nhwdec        {}\ncodec        {} {}x{}\ndropped      vo {} · dec {} · mistimed {}\navsync       {}",
                        shared.render_line.lock().unwrap(),
                        get("container-fps"),
                        get("display-fps"),
                        get("hwdec-current"),
                        get("video-codec"),
                        get("width"),
                        get("height"),
                        get("frame-drop-count"),
                        get("decoder-frame-drop-count"),
                        get("mistimed-frame-count"),
                        get("avsync"),
                    );
                    if tick % 20 == 0 {
                        println!("[spike stats]\n{text}");
                    }
                    let mut stats = shared.stats.lock().unwrap();
                    stats.text = text;
                    stats.time = player.get_f64("time-pos").unwrap_or(0.0);
                    stats.percent = player.get_f64("percent-pos").unwrap_or(0.0);
                }
                tick += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
        })
        .unwrap();
}
