//! Workaround for tauri-apps/tauri#16189: under CEF's external message pump,
//! Chromium's `MessagePumpGlib` leaves a work source on the default GLib context
//! whose `prepare` always returns a 0 timeout, so the main thread never blocks and
//! spins a full core while idle. The runtime's own pump already receives all
//! scheduling through `OnScheduleMessagePumpWork`, so that source can go.
//!
//! Must run on the main thread after `cef::initialize` (Tauri's `setup` is fine).
//! Remove once tauri-runtime-cef destroys the source itself.

use std::mem;

use glib_sys as ffi;

/// Destroys Chromium's work source and returns how many sources matched.
/// Match: `prepare` lives in libcef, priority `G_PRIORITY_DEFAULT_IDLE`, one poll fd, which is a pipe.
pub fn destroy_chromium_work_source() -> usize {
    let Some(cef_base) = module_base(cef::sys::cef_initialize as *const libc::c_void) else {
        return 0;
    };
    let mut destroyed = 0;
    unsafe {
        let context = ffi::g_main_context_default();
        // Source ids are allocated sequentially; a fresh attach yields the next one.
        let probe = ffi::g_idle_source_new();
        let upper = ffi::g_source_attach(probe, context);
        ffi::g_source_destroy(probe);
        ffi::g_source_unref(probe);

        for id in 1..upper {
            let source = ffi::g_main_context_find_source_by_id(context, id);
            if source.is_null() || (*source).source_funcs.is_null() {
                continue;
            }
            let Some(prepare) = (*(*source).source_funcs).prepare else {
                continue;
            };
            if module_base(prepare as *const libc::c_void) != Some(cef_base)
                || ffi::g_source_get_priority(source) != ffi::G_PRIORITY_DEFAULT_IDLE
            {
                continue;
            }
            let poll_fds = (*source).poll_fds;
            if poll_fds.is_null() || !(*poll_fds).next.is_null() {
                continue;
            }
            let fd = (*((*poll_fds).data as *const ffi::GPollFD)).fd;
            let mut stat: libc::stat = mem::zeroed();
            if libc::fstat(fd, &mut stat) != 0 || (stat.st_mode & libc::S_IFMT) != libc::S_IFIFO {
                continue;
            }
            ffi::g_source_destroy(source);
            destroyed += 1;
        }
    }
    destroyed
}

fn module_base(address: *const libc::c_void) -> Option<*mut libc::c_void> {
    let mut info: libc::Dl_info = unsafe { mem::zeroed() };
    (unsafe { libc::dladdr(address, &mut info) } != 0).then_some(info.dli_fbase)
}
