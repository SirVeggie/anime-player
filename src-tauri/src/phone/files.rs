//! Opening files safely inside a library folder, and private files.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

pub use crate::portable::hex;

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

/// `n` bytes from the system's secure random source, as hex.
pub fn random_hex(n: usize) -> io::Result<String> {
    let mut bytes = vec![0; n];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(hex(&bytes))
}

pub fn is_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_video(path: &str) -> bool {
    const TYPES: &[&str] = &[
        "mkv", "mp4", "m4v", "avi", "webm", "mov", "wmv", "flv", "ts", "m2ts", "ogm", "mpg", "mpeg",
    ];
    path.rsplit_once('.').is_some_and(|(_, end)| TYPES.iter().any(|t| end.eq_ignore_ascii_case(t)))
}

/// Whether `file` is below `root`, by name alone.
pub fn inside(root: &Path, file: &Path) -> bool {
    let (root, file) = (plain(root), plain(file));
    file != root && file.starts_with(root)
}

fn plain(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for part in Path::new(&crate::paths::path_key(&path.to_string_lossy())).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            part => result.push(part),
        }
    }
    result
}

/// Opens a file and checks where the opened file really is, so a link in any folder on the
/// way can't lead outside `root`. `None` when it does.
pub fn open_inside(root: &str, path: &str) -> io::Result<Option<File>> {
    let root = fs::canonicalize(root)?;
    let file = open(Path::new(path))?;
    let real = real_path(&file)?;
    Ok((inside(&root, &real) && is_video(&real.to_string_lossy())).then_some(file))
}

/// Never follows a link in the last part, and never waits on a pipe.
#[cfg(not(windows))]
pub fn open(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW).open(path)
}

#[cfg(not(windows))]
fn real_path(file: &File) -> io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    fs::canonicalize(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

/// Links are followed here. [`open_inside`] asks Windows for the opened file's final path.
#[cfg(windows)]
pub fn open(path: &Path) -> io::Result<File> {
    File::open(path)
}

/// In the same form as `fs::canonicalize`, which uses this call too.
#[cfg(windows)]
fn real_path(file: &File) -> io::Result<PathBuf> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED};

    let mut name = vec![0u16; 1024];
    loop {
        let length = unsafe {
            GetFinalPathNameByHandleW(HANDLE(file.as_raw_handle()), &mut name, FILE_NAME_NORMALIZED)
        } as usize;
        if length == 0 {
            return Err(io::Error::last_os_error());
        }
        if length < name.len() {
            return Ok(std::ffi::OsString::from_wide(&name[..length]).into());
        }
        name.resize(length + 1, 0);
    }
}

/// Replaces `path` with a file that only this user can read.
pub fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let part = path.with_extension("tmp");
    if let Err(error) = fs::remove_file(&part) {
        if error.kind() != io::ErrorKind::NotFound {
            return Err(error);
        }
    }
    let mut file = create_private(&part)?;
    file.write_all(data)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&part, path)
}

#[cfg(not(windows))]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

/// The portable data folder may be readable by everyone on the PC, so the file gets its own
/// access list: this user and the system.
#[cfg(windows)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::windows::io::FromRawHandle;
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, LocalFree, GENERIC_WRITE, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        // Room for TOKEN_USER and the longest SID, aligned for both.
        let mut user = [0u64; 16];
        let mut length = 0;
        let read = GetTokenInformation(
            token,
            TokenUser,
            Some(user.as_mut_ptr().cast()),
            std::mem::size_of_val(&user) as u32,
            &mut length,
        );
        let _ = CloseHandle(token);
        read?;
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut sid)?;
        let access = sid.to_string().map(|sid| format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)"));
        LocalFree(Some(HLOCAL(sid.0.cast())));

        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(access.map_err(io::Error::other)?),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        let file = CreateFileW(
            &HSTRING::from(path.as_os_str()),
            GENERIC_WRITE.0,
            FILE_SHARE_NONE,
            Some(&attributes),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            None,
        );
        LocalFree(Some(HLOCAL(descriptor.0)));
        Ok(File::from_raw_handle(file?.0))
    }
}
