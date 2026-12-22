//! Free space and file system of the drive under a folder.

use std::io;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Volume {
    pub free: u64,
    pub total: u64,
    /// FAT32 can't hold files of 4 GiB or more.
    pub fat32: bool,
    /// Changes when another drive answers at the same path.
    pub id: u64,
}

#[cfg(not(windows))]
pub fn volume(path: &Path) -> io::Result<Volume> {
    use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
    const MSDOS_SUPER_MAGIC: i64 = 0x4d44;
    let id = std::fs::metadata(path)?.dev();
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut info: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(name.as_ptr(), &mut info) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let block = info.f_bsize as u64;
    Ok(Volume {
        free: info.f_bavail as u64 * block,
        total: info.f_blocks as u64 * block,
        fat32: info.f_type as i64 == MSDOS_SUPER_MAGIC,
        id,
    })
}

#[cfg(windows)]
pub fn volume(path: &Path) -> io::Result<Volume> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetVolumeInformationW, GetVolumePathNameW};
    std::fs::metadata(path)?;
    let folder = HSTRING::from(path.as_os_str());
    let mut root = [0u16; 1024];
    let mut system = [0u16; 64];
    let (mut free, mut total, mut serial) = (0u64, 0u64, 0u32);
    unsafe {
        GetDiskFreeSpaceExW(&folder, Some(&mut free), Some(&mut total), None).map_err(io::Error::other)?;
        GetVolumePathNameW(&folder, &mut root).map_err(io::Error::other)?;
        let end = root.iter().position(|&c| c == 0).unwrap_or(root.len());
        let root = HSTRING::from_wide(&root[..end]);
        // A network share may not name its file system. That only loses the FAT32 warning.
        let _ = GetVolumeInformationW(&root, None, Some(&mut serial), None, None, Some(&mut system));
    }
    Ok(Volume { free, total, fat32: String::from_utf16_lossy(&system).starts_with("FAT"), id: serial.into() })
}

/// Everything written so far is on the drive once this returns.
pub fn flush(path: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let folder = std::fs::File::open(path)?;
        if unsafe { libc::syncfs(folder.as_raw_fd()) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // Windows has already flushed each file. This confirms that the drive is still there.
    volume(path).map(|_| ())
}

/// Makes renames and new files in a folder durable. Not every file system supports it.
pub fn flush_folder(path: &Path) {
    #[cfg(unix)]
    if let Ok(folder) = std::fs::File::open(path) {
        let _ = folder.sync_all();
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub fn writable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::CString::new(path.as_os_str().as_bytes())
            .is_ok_and(|name| unsafe { libc::access(name.as_ptr(), libc::W_OK) } == 0)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        true
    }
}
