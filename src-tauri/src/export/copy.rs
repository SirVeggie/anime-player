//! Copies one video to the drive, resuming a partial file and hashing on the way.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::sync_channel;

use sha2::{Digest, Sha256};

use super::catalog::Episode;
use super::volume;
use crate::portable;

const BLOCK: usize = 1024 * 1024;
/// Partial files continue at multiples of this on every platform.
const CHUNK: u64 = 8 * 1024 * 1024;
/// Flushed this often, so progress is real and an unplugged drive loses little.
const FLUSH: u64 = 16 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Fail {
    Canceled,
    /// The other episodes can still go on.
    Episode(String),
    /// The drive is full or gone.
    Drive(String),
}

pub const FULL: &str = "The drive is full. Free some space on it, then retry.";
pub const GONE: &str = "The drive is no longer connected. Reconnect it, then retry.";
pub const TOO_LARGE: &str = "The file is over 4 GB, which this drive's FAT32 format can't hold. Reformat the drive as exFAT to copy it.";

/// Sorts a failed write into one episode's problem or the whole drive's.
pub fn drive_error(e: &io::Error) -> Fail {
    if let Some(code) = e.raw_os_error() {
        #[cfg(unix)]
        let gone = [libc::ENODEV, libc::ENXIO, libc::EIO, libc::ENOTCONN, libc::ESTALE].contains(&code);
        // Not ready, bad device, write fault, device gone and device I/O errors.
        #[cfg(windows)]
        let gone = [21, 29, 31, 55, 433, 1006, 1117, 1167].contains(&code);
        if gone {
            return Fail::Drive(GONE.into());
        }
    }
    match e.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Fail::Drive(FULL.into()),
        ErrorKind::ReadOnlyFilesystem => Fail::Drive("The drive is read-only. Check it for errors or a lock switch.".into()),
        ErrorKind::FileTooLarge => Fail::Episode(TOO_LARGE.into()),
        _ => Fail::Episode(format!("Cannot write to the drive: {e}")),
    }
}

fn source_error(e: io::Error) -> Fail {
    Fail::Episode(format!("Cannot read the file on this PC: {e}"))
}

/// Fills the buffer unless the file ends first.
fn read_block(file: &mut File, buffer: &mut [u8]) -> io::Result<usize> {
    let mut used = 0;
    while used < buffer.len() {
        match file.read(&mut buffer[used..]) {
            Ok(0) => break,
            Ok(n) => used += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(used)
}

/// `progress` gets the finished bytes of this file and whether they were newly written.
pub fn copy(
    episode: &Episode,
    folder: &Path,
    name: &str,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, bool) -> io::Result<()>,
) -> Result<String, Fail> {
    let changed = || Fail::Episode("The file changed on this PC. Rescan the library, then retry.".into());
    let mut input = File::open(&episode.path).map_err(source_error)?;
    let unchanged = |input: &File| {
        input.metadata().is_ok_and(|meta| portable::source_id(episode.row, &episode.path, &meta) == episode.source)
    };
    if !unchanged(&input) {
        return Err(changed());
    }
    let partial = folder.join(portable::partial(&episode.source));
    if fs::symlink_metadata(&partial).is_ok_and(|meta| !meta.is_file()) {
        return Err(Fail::Episode("Something else on the drive uses the name of the partial file.".into()));
    }
    let mut output = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&partial)
        .map_err(|e| drive_error(&e))?;

    // Keep what an earlier try wrote, as far as it still matches. A pulled drive can leave garbage.
    let size = episode.size;
    let length = output.metadata().map_err(|e| drive_error(&e))?.len();
    let keep = if length == size { size } else if length > size { 0 } else { length - length % CHUNK };
    let mut digest = Sha256::new();
    let mut at = 0;
    let (mut ours, mut theirs) = (vec![0; BLOCK], vec![0; BLOCK]);
    while at < keep {
        if cancel.load(Ordering::Relaxed) {
            return Err(Fail::Canceled);
        }
        let want = (keep - at).min(BLOCK as u64) as usize;
        let n = read_block(&mut input, &mut ours[..want]).map_err(source_error)?;
        // An unreadable block is written again. A lost drive fails on that write.
        let same = read_block(&mut output, &mut theirs[..want]).is_ok_and(|m| m == n && ours[..n] == theirs[..n]);
        if n != want || !same {
            break;
        }
        digest.update(&ours[..n]);
        at += n as u64;
        progress(at, false).map_err(|e| drive_error(&e))?;
    }
    output.set_len(at).map_err(|e| drive_error(&e))?;
    output.seek(SeekFrom::Start(at)).map_err(|e| drive_error(&e))?;
    input.seek(SeekFrom::Start(at)).map_err(source_error)?;

    let digest = std::thread::scope(|scope| {
        // Reads ahead while the drive writes.
        let (blocks, queue) = sync_channel::<io::Result<Vec<u8>>>(4);
        let input = &mut input;
        let reader = scope.spawn(move || {
            loop {
                let mut block = vec![0; BLOCK];
                let read = read_block(input, &mut block);
                match read {
                    Ok(0) => return digest,
                    Ok(n) => {
                        block.truncate(n);
                        digest.update(&block);
                        if blocks.send(Ok(block)).is_err() {
                            return digest;
                        }
                    }
                    Err(e) => {
                        let _ = blocks.send(Err(e));
                        return digest;
                    }
                }
            }
        });
        let mut unflushed = 0;
        for block in queue {
            if cancel.load(Ordering::Relaxed) {
                return Err(Fail::Canceled);
            }
            let block = block.map_err(source_error)?;
            if at + block.len() as u64 > size {
                return Err(changed());
            }
            output.write_all(&block).map_err(|e| drive_error(&e))?;
            at += block.len() as u64;
            unflushed += block.len() as u64;
            if unflushed >= FLUSH {
                output.sync_data().map_err(|e| drive_error(&e))?;
                unflushed = 0;
            }
            progress(at, true).map_err(|e| drive_error(&e))?;
        }
        reader.join().map_err(|_| Fail::Episode("Copying stopped unexpectedly.".into()))
    })?;
    output.sync_all().map_err(|e| drive_error(&e))?;
    if at != size || !unchanged(&input) {
        return Err(changed());
    }
    if output.metadata().map_err(|e| drive_error(&e))?.len() != size {
        return Err(Fail::Episode("The drive didn't keep the whole file. Retry it.".into()));
    }
    drop(output);

    let target = folder.join(name);
    // Renaming replaces on every platform, so make sure that nothing is there.
    if fs::symlink_metadata(&target).is_ok() {
        return Err(Fail::Episode("A file with this name appeared on the drive. Retry to keep both.".into()));
    }
    fs::rename(&partial, &target).map_err(|e| drive_error(&e))?;
    volume::flush_folder(folder);
    Ok(portable::hex(&digest.finalize()))
}
