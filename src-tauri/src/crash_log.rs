//! Append-only diagnostic log in the app's data directory (see [`crate::paths`]).
//!
//! Used for app lifecycle events, Rust panics, native faults (Windows exceptions,
//! Linux fatal signals), and frontend errors reported over IPC. Friends can zip
//! `diagnostic.log` when reporting bugs.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const LOG_FILE_NAME: &str = "diagnostic.log";
const OLD_LOG_FILE_NAME: &str = "diagnostic_old.log";
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static LOG_MUTEX: Mutex<()> = Mutex::new(());

pub fn init() {
    let path = resolve_log_path();
    let _ = LOG_PATH.set(path.clone());
    rotate_if_oversized(&path);
    install_panic_hook();
    install_native_crash_handler();
    log("INFO", &format!("diagnostic log: {}", path.display()));
    if let Ok(exe) = std::env::current_exe() {
        log("INFO", &format!("executable: {}", exe.display()));
    }
}

pub fn log(level: &str, message: &str) {
    let Some(path) = LOG_PATH.get() else {
        return;
    };
    let Ok(_guard) = LOG_MUTEX.lock() else {
        return;
    };
    if rotate_if_oversized(path) {
        #[cfg(target_os = "linux")]
        signal_log::reopen(path);
    }
    let timestamp = chrono_like_timestamp();
    let line = format!("[{timestamp}] [{level}] {message}\n");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

fn chrono_like_timestamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let Ok(duration) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return "unknown-time".to_string();
    };
    let secs = duration.as_secs();
    let millis = duration.subsec_millis();
    let days = secs / 86_400;
    let day_secs = secs % 86_400;
    let hours = day_secs / 3600;
    let minutes = (day_secs % 3600) / 60;
    let seconds = day_secs % 60;
    // Approximate UTC date from unix epoch (good enough for diagnostics).
    let (year, month, day) = unix_days_to_ymd(days);
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

fn unix_days_to_ymd(mut days: u64) -> (u64, u64, u64) {
    // Civil calendar from days since 1970-01-01 (algorithm from Howard Hinnant).
    days += 719_468;
    let era = days / 146_097;
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

fn resolve_log_path() -> PathBuf {
    if let Ok(data_dir) = crate::paths::app_data_dir() {
        if fs::create_dir_all(&data_dir).is_ok() {
            return data_dir.join(LOG_FILE_NAME);
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.join(LOG_FILE_NAME)))
        .unwrap_or_else(|| PathBuf::from(LOG_FILE_NAME))
}

/// Moves an oversized log aside; returns whether it did.
fn rotate_if_oversized(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if meta.len() <= MAX_LOG_BYTES {
        return false;
    }
    let backup = old_log_path(path);
    let _ = fs::remove_file(&backup);
    fs::rename(path, backup).is_ok()
}

fn old_log_path(path: &Path) -> PathBuf {
    path.parent()
        .map(|parent| parent.join(OLD_LOG_FILE_NAME))
        .unwrap_or_else(|| PathBuf::from(OLD_LOG_FILE_NAME))
}

fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "Box<dyn Any>".to_string());
        let location = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "unknown".to_string());
        log("PANIC", &format!("{payload} at {location}"));
        let backtrace = std::backtrace::Backtrace::force_capture();
        log("PANIC", &format!("backtrace:\n{backtrace}"));
        default_hook(info);
    }));
}

#[cfg(windows)]
fn install_native_crash_handler() {
    use std::sync::atomic::{AtomicBool, Ordering};

    static INSTALLED: AtomicBool = AtomicBool::new(false);
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }

    unsafe {
        windows::Win32::System::Diagnostics::Debug::SetUnhandledExceptionFilter(Some(
            native_exception_filter,
        ));
    }
}

#[cfg(windows)]
unsafe extern "system" fn native_exception_filter(
    exception_info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> i32 {
    use windows::Win32::System::Diagnostics::Debug::EXCEPTION_CONTINUE_SEARCH;

    if !exception_info.is_null() {
        let info = &*exception_info;
        if let Some(record) = info.ExceptionRecord.as_ref() {
            let code = record.ExceptionCode.0 as u32;
            let address = record.ExceptionAddress as usize;
            log(
                "FATAL",
                &format!("unhandled native exception: code=0x{code:08X} at 0x{address:X}"),
            );
        }
    }
    EXCEPTION_CONTINUE_SEARCH
}

#[cfg(not(any(windows, target_os = "linux")))]
fn install_native_crash_handler() {}

/// Logs fatal signals (segfaults in libmpv, ffmpeg, CEF glue, ...) before the process dies.
#[cfg(target_os = "linux")]
fn install_native_crash_handler() {
    if let Some(path) = LOG_PATH.get() {
        signal_log::install(path);
    }
}

/// Fatal-signal logging. The handler may only use async-signal-safe calls, so the log file
/// is opened up front and the handler writes a fixed line with `write(2)`, then restores
/// the previous handler (Rust's stack-overflow guard, or the default) and re-raises.
/// The CEF runtime restores handlers installed before Chromium starts, so these survive.
#[cfg(target_os = "linux")]
mod signal_log {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicI32, Ordering};

    const SIGNALS: [libc::c_int; 5] = [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGABRT];

    static LOG_FD: AtomicI32 = AtomicI32::new(-1);
    static mut PREVIOUS: [libc::sigaction; 5] = unsafe { std::mem::zeroed() };

    fn open(path: &Path) -> Option<libc::c_int> {
        let path = CString::new(path.as_os_str().as_bytes()).ok()?;
        let fd = unsafe {
            libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_APPEND | libc::O_CREAT | libc::O_CLOEXEC, 0o644)
        };
        (fd >= 0).then_some(fd)
    }

    pub fn install(path: &Path) {
        let Some(fd) = open(path) else {
            return;
        };
        if LOG_FD.compare_exchange(-1, fd, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            unsafe { libc::close(fd) };
            return;
        }
        for (index, &signal) in SIGNALS.iter().enumerate() {
            unsafe {
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction =
                    handler as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) as libc::sighandler_t;
                action.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
                libc::sigemptyset(&mut action.sa_mask);
                libc::sigaction(signal, &action, std::ptr::addr_of_mut!(PREVIOUS[index]));
            }
        }
    }

    /// After a rotation, points the handler's descriptor at the new file (atomically, via dup2).
    pub fn reopen(path: &Path) {
        let current = LOG_FD.load(Ordering::SeqCst);
        if current < 0 {
            return;
        }
        if let Some(fd) = open(path) {
            unsafe {
                libc::dup2(fd, current);
                libc::close(fd);
            }
        }
    }

    extern "C" fn handler(signal: libc::c_int, _info: *mut libc::siginfo_t, _context: *mut libc::c_void) {
        let name: &[u8] = match signal {
            libc::SIGSEGV => b"SIGSEGV",
            libc::SIGBUS => b"SIGBUS",
            libc::SIGILL => b"SIGILL",
            libc::SIGFPE => b"SIGFPE",
            libc::SIGABRT => b"SIGABRT",
            _ => b"signal",
        };
        let fd = LOG_FD.load(Ordering::SeqCst);
        if fd >= 0 {
            for part in [&b"[no timestamp: signal handler] [FATAL] fatal signal "[..], name, b"\n"] {
                unsafe { libc::write(fd, part.as_ptr().cast(), part.len()) };
            }
        }
        if let Some(index) = SIGNALS.iter().position(|&s| s == signal) {
            unsafe {
                libc::sigaction(signal, std::ptr::addr_of!(PREVIOUS[index]), std::ptr::null_mut());
                libc::raise(signal);
            }
        }
    }
}
