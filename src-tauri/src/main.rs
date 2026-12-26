// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// CEF runs this binary again for its helper processes; the entry point routes those.
#[cfg_attr(target_os = "linux", tauri_runtime_cef::cef_entry_point)]
fn main() {
    if std::env::args().any(|arg| arg == "--apply-update") {
        std::process::exit(kinokoi_lib::apply_pending_update());
    }
    kinokoi_lib::run()
}
