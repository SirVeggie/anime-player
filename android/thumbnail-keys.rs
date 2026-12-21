// Match the Linux desktop cache in media_tools::cache_key without exposing file paths.
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{self, Read};
use std::time::UNIX_EPOCH;

fn main() -> io::Result<()> {
    let mut paths = String::new();
    io::stdin().read_to_string(&mut paths)?;
    for path in paths.split_terminator('\0') {
        if let Ok(meta) = std::fs::metadata(path) {
            let modified = meta.modified()?.duration_since(UNIX_EPOCH).unwrap_or_default();
            let mut key = DefaultHasher::new();
            path.hash(&mut key);
            meta.len().hash(&mut key);
            modified.as_secs().hash(&mut key);
            println!("{:016x}-184.jpg", key.finish());
        } else {
            println!();
        }
    }
    Ok(())
}
