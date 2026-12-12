//! Minimal libmpv FFI: client API plus the OpenGL render API.

use std::ffi::{c_char, c_int, c_void, CStr, CString};

#[repr(C)]
pub struct RenderParam {
    pub kind: c_int,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct OpenGlInitParams {
    pub get_proc_address: unsafe extern "C" fn(ctx: *mut c_void, name: *const c_char) -> *mut c_void,
    pub get_proc_address_ctx: *mut c_void,
}

#[repr(C)]
pub struct OpenGlFbo {
    pub fbo: c_int,
    pub w: c_int,
    pub h: c_int,
    pub internal_format: c_int,
}

pub const PARAM_INVALID: c_int = 0;
pub const PARAM_API_TYPE: c_int = 1;
pub const PARAM_OPENGL_INIT_PARAMS: c_int = 2;
pub const PARAM_OPENGL_FBO: c_int = 3;
pub const PARAM_FLIP_Y: c_int = 4;
pub const PARAM_X11_DISPLAY: c_int = 8;
pub const PARAM_ADVANCED_CONTROL: c_int = 10;
pub const PARAM_BLOCK_FOR_TARGET_TIME: c_int = 12;
pub const UPDATE_FRAME: u64 = 1;

#[link(name = "mpv")]
extern "C" {
    fn mpv_create() -> *mut c_void;
    fn mpv_initialize(ctx: *mut c_void) -> c_int;
    fn mpv_set_option_string(ctx: *mut c_void, name: *const c_char, data: *const c_char) -> c_int;
    fn mpv_command(ctx: *mut c_void, args: *mut *const c_char) -> c_int;
    fn mpv_get_property_string(ctx: *mut c_void, name: *const c_char) -> *mut c_char;
    fn mpv_free(data: *mut c_void);
    fn mpv_error_string(error: c_int) -> *const c_char;
    pub fn mpv_render_context_create(res: *mut *mut c_void, mpv: *mut c_void, params: *mut RenderParam) -> c_int;
    pub fn mpv_render_context_set_update_callback(
        ctx: *mut c_void,
        callback: Option<unsafe extern "C" fn(*mut c_void)>,
        callback_ctx: *mut c_void,
    );
    pub fn mpv_render_context_update(ctx: *mut c_void) -> u64;
    pub fn mpv_render_context_render(ctx: *mut c_void, params: *mut RenderParam) -> c_int;
    pub fn mpv_render_context_report_swap(ctx: *mut c_void);
}

/// A libmpv client handle. Client API calls are thread-safe.
#[derive(Clone, Copy)]
pub struct Mpv(pub *mut c_void);
unsafe impl Send for Mpv {}
unsafe impl Sync for Mpv {}

fn err(rc: c_int) -> String {
    unsafe { CStr::from_ptr(mpv_error_string(rc)) }.to_string_lossy().into_owned()
}

impl Mpv {
    pub fn create() -> Result<Self, String> {
        let ctx = unsafe { mpv_create() };
        if ctx.is_null() {
            return Err("mpv_create failed".into());
        }
        Ok(Self(ctx))
    }

    pub fn set_option(&self, name: &str, value: &str) -> Result<(), String> {
        let (n, v) = (CString::new(name).unwrap(), CString::new(value).unwrap());
        match unsafe { mpv_set_option_string(self.0, n.as_ptr(), v.as_ptr()) } {
            0 => Ok(()),
            rc => Err(format!("{name}={value}: {}", err(rc))),
        }
    }

    pub fn initialize(&self) -> Result<(), String> {
        match unsafe { mpv_initialize(self.0) } {
            0 => Ok(()),
            rc => Err(format!("mpv_initialize: {}", err(rc))),
        }
    }

    pub fn command(&self, args: &[&str]) -> Result<(), String> {
        let owned: Vec<CString> = args.iter().map(|a| CString::new(*a).unwrap()).collect();
        let mut ptrs: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        match unsafe { mpv_command(self.0, ptrs.as_mut_ptr()) } {
            0 => Ok(()),
            rc => Err(format!("{args:?}: {}", err(rc))),
        }
    }

    pub fn get(&self, name: &str) -> Option<String> {
        let n = CString::new(name).unwrap();
        let raw = unsafe { mpv_get_property_string(self.0, n.as_ptr()) };
        if raw.is_null() {
            return None;
        }
        let value = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
        unsafe { mpv_free(raw.cast()) };
        Some(value)
    }

    pub fn get_f64(&self, name: &str) -> Option<f64> {
        self.get(name)?.parse().ok()
    }
}
