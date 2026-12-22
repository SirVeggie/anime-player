//! The export folder: which series and videos it has, and safe manifest writes.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::catalog::Episode;
use super::volume;
use crate::portable;

pub struct Entry {
    pub name: String,
    /// Regular files only, never links.
    pub size: Option<u64>,
}

pub fn list(folder: &Path) -> io::Result<Vec<Entry>> {
    fs::read_dir(folder)?
        .map(|entry| {
            let entry = entry?;
            let size = if entry.file_type()?.is_file() { Some(entry.metadata()?.len()) } else { None };
            Ok(Entry { name: entry.file_name().to_string_lossy().into_owned(), size })
        })
        .collect()
}

pub enum Owner {
    /// A folder without a manifest. The first series with this name may use it.
    Free,
    /// Another library, or a manifest we can't read.
    Other,
    Series(String, Option<Value>),
}

pub struct Folder {
    pub name: String,
    pub owner: Owner,
    pub exists: bool,
}

pub struct Drive {
    pub root: PathBuf,
    pub folders: Vec<Folder>,
    /// Names in the root that aren't folders.
    others: Vec<String>,
}

impl Drive {
    pub fn read(root: &Path) -> io::Result<Self> {
        let mut drive = Self { root: root.to_path_buf(), folders: Vec::new(), others: Vec::new() };
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            if entry.file_type()?.is_dir() {
                let owner = owner(&entry.path());
                drive.folders.push(Folder { name, owner, exists: true });
            } else {
                drive.others.push(name);
            }
        }
        Ok(drive)
    }

    /// The folder for a series, claimed so that another one with the same name can't take it.
    pub fn folder(&mut self, id: &str, title: &str) -> Result<usize, String> {
        let name = portable::folder(title);
        let mine = |f: &Folder| matches!(&f.owner, Owner::Series(owner, _) if owner == id);
        let named = self.folders.iter().position(|f| mine(f) && portable::same(&f.name, &name));
        if let Some(at) = named.or_else(|| self.folders.iter().position(mine)) {
            return Ok(at);
        }
        for name in [name.clone(), portable::taken(&name, id)] {
            match self.folders.iter().position(|f| portable::same(&f.name, &name)) {
                Some(at) if matches!(self.folders[at].owner, Owner::Free) => {
                    self.folders[at].owner = Owner::Series(id.into(), None);
                    return Ok(at);
                }
                Some(_) => {}
                None if self.others.iter().any(|other| portable::same(other, &name)) => {}
                None => {
                    self.folders.push(Folder { name, owner: Owner::Series(id.into(), None), exists: false });
                    return Ok(self.folders.len() - 1);
                }
            }
        }
        Err(format!("Another folder on the drive already uses the name \"{name}\"."))
    }

    pub fn path(&self, folder: usize) -> PathBuf {
        self.root.join(&self.folders[folder].name)
    }

    pub fn manifest(&self, folder: usize) -> Option<&Value> {
        match &self.folders[folder].owner {
            Owner::Series(_, manifest) => manifest.as_ref(),
            _ => None,
        }
    }
}

fn owner(folder: &Path) -> Owner {
    for name in [portable::MANIFEST, portable::STAGED] {
        let path = folder.join(name);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_file() && meta.len() <= portable::MAX_MANIFEST => {}
            _ => return Owner::Other,
        }
        let mut text = String::new();
        let read = File::open(&path).and_then(|f| f.take(portable::MAX_MANIFEST).read_to_string(&mut text));
        return match read.ok().and_then(|_| portable::parse(&text)) {
            Some((id, json)) => Owner::Series(id, Some(json)),
            None => Owner::Other,
        };
    }
    Owner::Free
}

pub enum Place {
    /// Already on the drive under this name.
    Present(String),
    /// Copy to this name. Some bytes may be there from an earlier try.
    Copy { name: String, partial: u64 },
}

pub fn place(files: &[Entry], episode: &Episode) -> Result<Place, String> {
    let name = portable::file(&episode.name);
    let other = portable::other_release(&name, &episode.source);
    let find = |name: &str| files.iter().find(|f| portable::same(&f.name, name));
    for wanted in [&name, &other] {
        if let Some(found) = find(wanted).filter(|f| f.size == Some(episode.size)) {
            return Ok(Place::Present(found.name.clone()));
        }
    }
    let partial = portable::partial(&episode.source);
    let partial = files.iter().find(|f| f.name == partial).and_then(|f| f.size).unwrap_or(0).min(episode.size);
    match [name, other].into_iter().find(|name| find(name).is_none()) {
        Some(name) => Ok(Place::Copy { name, partial }),
        None => Err("The drive already has a different file with this name.".into()),
    }
}

/// Swaps in new contents. Interrupted at any point, one of the two names stays readable.
pub fn replace(folder: &Path, name: &str, staged: &str, bytes: &[u8]) -> io::Result<()> {
    let target = folder.join(name);
    let temp = folder.join(staged);
    // Without a finished file, a staged one may be the only copy. Finish it first.
    if fs::symlink_metadata(&target).is_err_and(|e| e.kind() == ErrorKind::NotFound) {
        match fs::rename(&temp, &target) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    match fs::remove_file(&temp) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut file = OpenOptions::new().write(true).create_new(true).open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    // Replaces in one step, so there is never a moment without a manifest.
    fs::rename(&temp, &target)?;
    volume::flush_folder(folder);
    Ok(())
}
