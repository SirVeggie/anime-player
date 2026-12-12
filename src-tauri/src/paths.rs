//! Where the app keeps its data, and how file paths are compared.
//!
//! Windows keeps the portable `data/` folder beside the executable. Linux follows the
//! XDG base directories: `$XDG_DATA_HOME/anime-player`, else `~/.local/share/anime-player`.
//! `ANIME_PLAYER_DATA_DIR` overrides both (tests, side-by-side installs).

use std::path::{Path, PathBuf};

pub const DATA_DIR_ENV: &str = "ANIME_PLAYER_DATA_DIR";

#[cfg(not(windows))]
const APP_DIR_NAME: &str = "anime-player";

/// The app's data directory. Not created here; callers create what they write into.
pub fn app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = non_empty_env(DATA_DIR_ENV) {
        return Ok(PathBuf::from(dir));
    }
    platform_data_dir()
}

#[cfg(windows)]
fn platform_data_dir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("failed to resolve exe path: {e}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| format!("failed to resolve parent directory for {exe:?}"))?;
    Ok(dir.join("data"))
}

#[cfg(not(windows))]
fn platform_data_dir() -> Result<PathBuf, String> {
    xdg_data_dir(non_empty_env("XDG_DATA_HOME"), non_empty_env("HOME"))
        .ok_or_else(|| "neither XDG_DATA_HOME nor HOME is set".to_string())
}

/// `$XDG_DATA_HOME/anime-player`, else `$HOME/.local/share/anime-player`. The spec says a
/// relative `XDG_DATA_HOME` is invalid and must be ignored.
#[cfg(not(windows))]
fn xdg_data_dir(xdg_data_home: Option<String>, home: Option<String>) -> Option<PathBuf> {
    if let Some(xdg) = xdg_data_home.filter(|dir| Path::new(dir).is_absolute()) {
        return Some(PathBuf::from(xdg).join(APP_DIR_NAME));
    }
    home.map(|home| PathBuf::from(home).join(".local").join("share").join(APP_DIR_NAME))
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

/// Key for deciding whether two paths name the same file. Windows paths are
/// case-insensitive and accept both separators; Linux paths are compared as they are.
pub fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

/// Like [`path_key`], in the `/`-separated form the video caches use as their key.
pub fn video_path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/").to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

/// Path text for cache identities (fingerprints, scrub sprites): lowercased on Windows,
/// as it always was there, and kept as is on case-sensitive Linux.
pub fn cache_identity(path: &str) -> String {
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

/// Whether two paths name the same file, by [`path_key`].
pub fn same_path(a: &Path, b: &Path) -> bool {
    path_key(&a.to_string_lossy()) == path_key(&b.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[test]
    fn xdg_data_home_wins_over_home() {
        let dir = xdg_data_dir(Some("/data/xdg".into()), Some("/home/u".into()));
        assert_eq!(dir, Some(PathBuf::from("/data/xdg/anime-player")));
    }

    #[cfg(not(windows))]
    #[test]
    fn relative_xdg_data_home_is_ignored() {
        let dir = xdg_data_dir(Some("relative/dir".into()), Some("/home/u".into()));
        assert_eq!(dir, Some(PathBuf::from("/home/u/.local/share/anime-player")));
    }

    #[cfg(not(windows))]
    #[test]
    fn no_home_and_no_xdg_gives_none() {
        assert_eq!(xdg_data_dir(None, None), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn linux_path_keys_are_case_sensitive() {
        assert_ne!(path_key("/mnt/a/Show.mkv"), path_key("/mnt/a/show.mkv"));
        assert_eq!(video_path_key("/mnt/a/Show.mkv"), "/mnt/a/Show.mkv");
        assert!(same_path(Path::new("/mnt/a/b.mkv"), Path::new("/mnt/a/b.mkv")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_keys_ignore_case_and_separators() {
        assert_eq!(path_key("G:/Videos/Show.mkv"), path_key("g:\\videos\\show.MKV"));
        assert_eq!(video_path_key("G:\\Videos\\A.mkv"), "g:/videos/a.mkv");
    }
}
