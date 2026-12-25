use std::sync::Mutex;

use tauri::{Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg(windows)]
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_REASON,
    },
    ProcessFailedEventHandler,
};
#[cfg(windows)]
use windows::core::Interface;

mod anilist;
mod app_lifecycle;
mod crash_log;
mod db;
#[cfg(target_os = "linux")]
mod idle_fix;
mod library;
mod library_ops;
mod media_tools;
mod scanner;
mod track_prefs;
mod watcher;

mod disk_volume;
mod export;
mod jobs;
mod mpv;
#[cfg(target_os = "linux")]
mod mpris;
mod op_ed;
mod paths;
mod phone;
mod portable;
mod scrub_preview;
mod thumbnails;
mod updater;
#[cfg(target_os = "linux")]
mod video_linux;

use mpv::MpvHandle;

/// Default sidebar width in CSS pixels. Mirrors `SIDEBAR_PX` in
/// `src/App.tsx`. Used by the native resize handler before the frontend
/// has had a chance to register its own value via `mpv_init`.
const DEFAULT_SIDEBAR_PX: f64 = 360.0;

#[derive(Debug, Clone, Copy)]
struct MpvPreviewRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    window_width: f64,
    window_height: f64,
}

struct AppState {
    pub(crate) mpv: Mutex<Option<MpvHandle>>,
    /// Last sidebar width (CSS px) the frontend asked us to apply. Read
    /// by the native resize handler so it can re-issue
    /// `video-margin-ratio-left` on every WM_SIZE without needing a JS
    /// round-trip per frame.
    sidebar_px: Mutex<f64>,
    preview_rect: Mutex<Option<MpvPreviewRect>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            mpv: Mutex::new(None),
            sidebar_px: Mutex::new(DEFAULT_SIDEBAR_PX),
            preview_rect: Mutex::new(None),
        }
    }
}

/// Re-compute the `video-margin-ratio-left` for the current sidebar
/// width. The Tauri main HWND covers the whole client area; libmpv
/// renders into the same canvas. To keep the video confined to the
/// right pane (or pushed fully off-screen while hidden) we tell mpv to
/// leave that fraction of its canvas empty on the left. The opaque
/// sidebar then visually covers the empty strip.
fn apply_layout_to_mpv(mpv: &MpvHandle, window_width: f64, sidebar_px: f64) -> Result<(), String> {
    mpv.set_option_string("video-margin-ratio-right", "0.000000")?;
    mpv.set_option_string("video-margin-ratio-top", "0.000000")?;
    mpv.set_option_string("video-margin-ratio-bottom", "0.000000")?;
    let ratio = if window_width > 0.0 {
        (sidebar_px / window_width).clamp(0.0, 1.0)
    } else {
        0.0
    };
    mpv.set_option_string("video-margin-ratio-left", &format!("{ratio:.6}"))
}

fn apply_preview_rect_to_mpv(mpv: &MpvHandle, rect: MpvPreviewRect) -> Result<(), String> {
    let ww = rect.window_width.max(1.0);
    let wh = rect.window_height.max(1.0);
    let left = (rect.x / ww).clamp(0.0, 1.0);
    let right = ((ww - rect.x - rect.width) / ww).clamp(0.0, 1.0);
    let top = (rect.y / wh).clamp(0.0, 1.0);
    let bottom = ((wh - rect.y - rect.height) / wh).clamp(0.0, 1.0);
    mpv.set_option_string("video-margin-ratio-left", &format!("{left:.6}"))?;
    mpv.set_option_string("video-margin-ratio-right", &format!("{right:.6}"))?;
    mpv.set_option_string("video-margin-ratio-top", &format!("{top:.6}"))?;
    mpv.set_option_string("video-margin-ratio-bottom", &format!("{bottom:.6}"))
}

fn apply_mpv_layout_from_state(
    state: &AppState,
    m: &MpvHandle,
    window_width: f64,
) -> Result<(), String> {
    if let Ok(preview_guard) = state.preview_rect.lock() {
        if let Some(rect) = *preview_guard {
            let mut updated = rect;
            updated.window_width = window_width;
            return apply_preview_rect_to_mpv(m, updated);
        }
    }
    let sidebar_px = state
        .sidebar_px
        .lock()
        .map(|g| *g)
        .unwrap_or(DEFAULT_SIDEBAR_PX);
    apply_layout_to_mpv(m, window_width, sidebar_px)
}

#[tauri::command]
fn mpv_init(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    window: tauri::Window,
    window_width: f64,
    sidebar_px: f64,
) -> Result<(), String> {
    if let Ok(mut g) = state.sidebar_px.lock() {
        *g = sidebar_px;
    }

    let mut guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.as_ref() {
        apply_layout_to_mpv(existing, window_width, sidebar_px)?;
        return Ok(());
    }

    crash_log::log("INFO", "mpv initializing");
    #[cfg(windows)]
    let handle = {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
        MpvHandle::new(hwnd, app)
    };
    // Linux draws the video in the app's own compositor (video_linux), not in a window of mpv's.
    #[cfg(target_os = "linux")]
    let handle = {
        let _ = &window;
        MpvHandle::new_for_render_api(app)
    };
    let handle = handle.map_err(|e| {
        crash_log::log("ERROR", &format!("mpv init failed: {e}"));
        e
    })?;
    apply_layout_to_mpv(&handle, window_width, sidebar_px)?;
    *guard = Some(handle);
    crash_log::log("INFO", "mpv initialized");
    Ok(())
}

#[tauri::command]
fn mpv_load(state: State<'_, AppState>, path: String) -> Result<(), String> {
    crash_log::log("INFO", &format!("mpv load: {path}"));
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.load(&path).map_err(|e| {
        crash_log::log("ERROR", &format!("mpv load failed: {path}: {e}"));
        e
    })
}

#[tauri::command]
fn mpv_cycle_pause(state: State<'_, AppState>) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        m.cycle_pause()?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_set_pause(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        m.set_pause(paused)?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_get_tracks(state: State<'_, AppState>) -> Result<Vec<mpv::MpvTrack>, String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.tracks()
}

#[tauri::command]
fn mpv_select_audio_track(state: State<'_, AppState>, track_id: i64) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.select_audio_track(track_id)
}

#[tauri::command]
fn mpv_select_subtitle_track(
    state: State<'_, AppState>,
    track_id: Option<i64>,
) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.select_subtitle_track(track_id)
}

#[tauri::command]
fn mpv_add_subtitle_file(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.add_subtitle_file(&path)
}

#[tauri::command]
fn mpv_get_video_geometry(
    state: State<'_, AppState>,
) -> Result<Option<mpv::MpvVideoGeometry>, String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.video_geometry()
}

#[tauri::command]
fn mpv_get_time_pos(state: State<'_, AppState>) -> Result<f64, String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.time_pos()
}

#[tauri::command]
fn mpv_get_playback_end_state(
    state: State<'_, AppState>,
) -> Result<mpv::MpvPlaybackEndState, String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    let m = guard.as_ref().ok_or("mpv has not been initialized yet")?;
    m.playback_end_state()
}

#[tauri::command]
fn mpv_seek(
    state: State<'_, AppState>,
    seconds: f64,
    keyframe: Option<bool>,
) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        if keyframe == Some(true) {
            m.seek_absolute_keyframes(seconds)?;
        } else {
            m.seek_absolute(seconds)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn mpv_seek_relative(state: State<'_, AppState>, delta: f64) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        m.seek_relative(delta)?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_set_layout(
    state: State<'_, AppState>,
    window_width: f64,
    sidebar_px: f64,
) -> Result<(), String> {
    if let Ok(mut g) = state.sidebar_px.lock() {
        *g = sidebar_px;
    }
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        apply_mpv_layout_from_state(&state, m, window_width)?;
    }
    Ok(())
}

/// Native `WindowEvent::Resized` / `ScaleFactorChanged` hook. Called on
/// the Tauri UI thread on every WM_SIZE. We update mpv's
/// `video-margin-ratio-left` in-process here instead of from a
/// JS `resize` listener; the JS path goes through `invoke()` which
/// adds an IPC round-trip per frame and noticeably degrades resize
/// smoothness while a video is playing.
fn handle_native_resize(app_handle: &tauri::AppHandle, physical_width: u32, scale_factor: f64) {
    let Some(state) = app_handle.try_state::<AppState>() else {
        return;
    };
    let Ok(guard) = state.mpv.lock() else {
        return;
    };
    let Some(m) = guard.as_ref() else {
        return;
    };
    #[cfg(target_os = "linux")]
    let scale_factor = scale_factor * video_linux::desktop::zoom();
    let logical_width = (physical_width as f64 / scale_factor.max(0.01)).max(1.0);
    if let Ok(mut preview_guard) = state.preview_rect.lock() {
        if let Some(rect) = preview_guard.as_mut() {
            rect.window_width = logical_width;
        }
    }
    let _ = apply_mpv_layout_from_state(&state, m, logical_width);
}

#[tauri::command]
fn mpv_set_preview_rect(
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    window_width: f64,
    window_height: f64,
) -> Result<(), String> {
    let rect = MpvPreviewRect {
        x,
        y,
        width,
        height,
        window_width: window_width.max(1.0),
        window_height: window_height.max(1.0),
    };
    if let Ok(mut guard) = state.preview_rect.lock() {
        *guard = Some(rect);
    }
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        apply_preview_rect_to_mpv(m, rect)?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_clear_preview_rect(
    state: State<'_, AppState>,
    window_width: f64,
    sidebar_px: f64,
) -> Result<(), String> {
    if let Ok(mut guard) = state.preview_rect.lock() {
        *guard = None;
    }
    if let Ok(mut g) = state.sidebar_px.lock() {
        *g = sidebar_px;
    }
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        apply_layout_to_mpv(m, window_width, sidebar_px)?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_set_volume(state: State<'_, AppState>, volume: f64) -> Result<(), String> {
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        m.set_volume(volume)?;
    }
    Ok(())
}

#[tauri::command]
fn mpv_stop(state: State<'_, AppState>) -> Result<(), String> {
    crash_log::log("INFO", "mpv stop");
    let guard = state.mpv.lock().map_err(|e| e.to_string())?;
    if let Some(m) = guard.as_ref() {
        m.stop()?;
    }
    Ok(())
}

#[tauri::command]
fn diagnostic_log(message: String, level: Option<String>) -> Result<(), String> {
    let level = level.as_deref().unwrap_or("INFO");
    crash_log::log(level, &message);
    Ok(())
}

#[cfg(windows)]
fn install_webview2_process_diagnostics(window: &tauri::WebviewWindow) {
    let install_result = window.with_webview(|platform_webview| {
        let Some(platform_webview) = platform_webview.downcast_ref::<tauri_runtime_wry::Webview>() else {
            crash_log::log("ERROR", "WebView2 diagnostics need the wry runtime");
            return;
        };
        let result: windows::core::Result<()> = unsafe {
            let environment = platform_webview.environment();
            let mut version = windows::core::PWSTR::null();
            if environment.BrowserVersionString(&mut version).is_ok() {
                crash_log::log(
                    "INFO",
                    &format!(
                        "WebView2 runtime version {}",
                        webview2_com::take_pwstr(version)
                    ),
                );
            }

            match platform_webview.controller().CoreWebView2() {
                Ok(webview) => {
                    let handler = ProcessFailedEventHandler::create(Box::new(|_, args| {
                        let Some(args) = args else {
                            crash_log::log(
                                "ERROR",
                                "WebView2 process failed without event details",
                            );
                            return Ok(());
                        };

                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                        let _ = args.ProcessFailedKind(&mut kind);

                        let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                        let mut exit_code = 0;
                        if let Ok(details) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                            let _ = details.Reason(&mut reason);
                            let _ = details.ExitCode(&mut exit_code);
                        }

                        crash_log::log(
                            "ERROR",
                            &format!(
                                "WebView2 process failed: kind={kind:?}, reason={reason:?}, exit_code={exit_code}"
                            ),
                        );
                        Ok(())
                    }));
                    let mut token = 0;
                    webview.add_ProcessFailed(&handler, &mut token)
                }
                Err(error) => Err(error),
            }
        };

        if let Err(error) = result {
            crash_log::log(
                "ERROR",
                &format!("WebView2 process diagnostics setup failed: {error}"),
            );
        }
    });

    if let Err(error) = install_result {
        crash_log::log(
            "ERROR",
            &format!("WebView2 diagnostics dispatch failed: {error}"),
        );
    }
}

pub use updater::apply_pending_update;

/// Chromium (CEF) on Linux, WebView2 through wry on Windows.
#[cfg(target_os = "linux")]
fn runtime() -> tauri_runtime_cef::Cef {
    // The main window's webview is windowless: video_linux paints it over the video and
    // forwards its native input.
    let cef = tauri_runtime_cef::Cef::default()
        .with_settings(|settings| settings.windowless_rendering_enabled = 1)
        .on_window_event(video_linux::on_window_event);
    // Dev switch: ANIME_PLAYER_CEF_DEBUG_PORT=9222 opens Chrome's DevTools protocol on localhost.
    match std::env::var("ANIME_PLAYER_CEF_DEBUG_PORT").ok().and_then(|port| port.parse().ok()) {
        // The runtime persists `devtools.remote_debugging.allowed = false` in the profile's
        // local state whenever the port is off, and never writes it back, so a later run
        // with the port would be refused. Global preferences apply after startup: the run
        // after the first one with the port listens.
        Some(port) => cef
            .global_preference("devtools.remote_debugging.allowed", true)
            .devtools(tauri_runtime_cef::DevToolsPolicy::Allowed)
            .remote_debugging(tauri_runtime_cef::RemoteDebugging::Port {
                port,
                allowed_origins: Vec::new(),
            }),
        None => cef,
    }
}

/// Linux: the main window is declared in tauri.conf.json but not created from it
/// (tauri.linux.conf.json sets `create: false`); it is built here with an offscreen webview.
#[cfg(target_os = "linux")]
fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    use tauri_runtime_cef::AsCefWebviewAttributes;

    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == video_linux::MAIN_WINDOW)
        .cloned()
    else {
        return Ok(());
    };
    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    if let Some(attributes) = builder.runtime_specific_attributes_mut().as_cef_webview_attributes_mut() {
        attributes.offscreen = Some(video_linux::offscreen());
    }
    builder.build()?;
    Ok(())
}

#[cfg(windows)]
fn runtime() -> tauri_runtime_wry::Wry {
    tauri_runtime_wry::Wry::default()
}

/// GTK names the X11 window class after GLib's program name, which is unset under the CEF
/// runtime, leaving the class empty. Hyprland rules and the .desktop entry match on it.
#[cfg(target_os = "linux")]
fn set_program_name() {
    unsafe { glib_sys::g_set_prgname(c"anime-player".as_ptr()) };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    {
        set_program_name();
        if app_lifecycle::forward_linux_launch() {
            return;
        }
    }
    crash_log::init();
    updater::try_apply_pending_on_startup();
    let builder = tauri::Builder::default()
        .runtime(runtime())
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            app_lifecycle::show_main_window(app);
            // The single-instance plugin forwards URLs via its deep-link feature.
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // The name earlier versions registered. Another one would start the app twice.
        .plugin(tauri_plugin_autostart::Builder::new().app_name("Anime Player").build())
        .setup(|app| {
            crash_log::log(
                "INFO",
                &format!("tauri setup (version {})", app.package_info().version),
            );
            #[cfg(target_os = "linux")]
            create_main_window(app)?;
            #[cfg(target_os = "linux")]
            if idle_fix::destroy_chromium_work_source() == 0 {
                crash_log::log(
                    "WARN",
                    "Chromium's GLib work source was not found; the idle main thread may spin",
                );
            }
            crash_log::log("INFO", "opening portable database");
            let db = db::AppDatabase::open_portable()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            crash_log::log("INFO", "database open ok");
            let close_into_tray = db
                .with_conn(|conn| library::read_close_into_tray(conn))
                .unwrap_or(false);
            app.manage(db);
            let db_ref = app.state::<db::AppDatabase>();
            app.manage(library_ops::LibraryOpsState::new(db_ref.inner()));
            // A queued rescan can enqueue media jobs as soon as it finishes.
            app.manage(jobs::JobsState::new(app.handle().clone(), db_ref.inner()));
            jobs::schedule_op_ed_reconcile(app.handle().clone());
            library_ops::start_queued_operations(app.handle().clone());

            app.manage(app_lifecycle::AppLifecycleState::new(false));
            app.manage(updater::UpdaterState::new());
            phone::init(app.handle());
            app.manage(watcher::LibraryWatcherState::new());
            app.manage(export::ExportState::default());
            if let Err(error) = watcher::start(app.handle()) {
                crash_log::log("ERROR", &format!("library watcher start failed: {error}"));
            }
            if close_into_tray {
                if let Err(error) = app_lifecycle::set_close_into_tray(app.handle(), true) {
                    crash_log::log("ERROR", &format!("tray setup failed: {error}"));
                }
            }
            app_lifecycle::reconcile_launch_at_startup_from_db(app.handle());

            // Scratch runs must not redirect desktop links away from the installed player.
            #[cfg(windows)]
            let _ = app.deep_link().register_all();
            #[cfg(target_os = "linux")]
            if std::env::var_os(paths::DATA_DIR_ENV).is_none() {
                if let Err(error) = app.deep_link().register_all() {
                    crash_log::log("WARN", &format!("deep link registration failed: {error}"));
                }
            }

            app.manage(AppState::default());
            #[cfg(target_os = "linux")]
            mpris::start(app.handle().clone());
            // Close-into-tray + mpv teardown / native resize.
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(windows)]
                install_webview2_process_diagnostics(&window);

                let app_handle = app.handle().clone();
                let window_for_handler = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        crash_log::log("INFO", "window close requested");
                        app_lifecycle::handle_close_requested(
                            &app_handle,
                            api,
                            &window_for_handler,
                        );
                    }
                    tauri::WindowEvent::Resized(size) => {
                        let scale = window_for_handler.scale_factor().unwrap_or(1.0);
                        handle_native_resize(&app_handle, size.width, scale);
                    }
                    tauri::WindowEvent::ScaleFactorChanged {
                        scale_factor,
                        new_inner_size,
                        ..
                    } => {
                        handle_native_resize(&app_handle, new_inner_size.width, *scale_factor);
                    }
                    _ => {}
                });
            }

            Ok(())
        });

    let builder = builder.invoke_handler(tauri::generate_handler![
        diagnostic_log,
        #[cfg(target_os = "linux")]
        video_linux::desktop::desktop_fullscreen,
        #[cfg(target_os = "linux")]
        video_linux::desktop::set_drag_region,
        #[cfg(target_os = "linux")]
        video_linux::desktop::desktop_window_layout,
        #[cfg(target_os = "linux")]
        video_linux::desktop::refresh_monitor_scale,
        #[cfg(target_os = "linux")]
        video_linux::desktop::set_player_cursor_hidden,

        library::scan_videos,
        library::get_library_state,
        library::get_anime_search_index,
        library::set_prefer_anilist_display_title,
        library::set_hide_anilist_features,
        library::set_automatic_file_discovery,
        library::set_launch_at_startup,
        library::set_close_into_tray,
        library::set_check_for_updates,
        library::set_skipped_update_version,
        updater::updater_get_status,
        updater::updater_check,
        updater::updater_start_download,
        updater::updater_apply_and_restart,
        phone::phone_get_state,
        phone::phone_set_enabled,
        phone::phone_create_pairing,
        phone::phone_remove_device,
        phone::phone_connect_relay,
        phone::phone_disconnect_relay,
        app_lifecycle::confirm_quit,
        app_lifecycle::hide_to_tray,
        library::add_root_folder,
        library::remove_root_folder,
        library::create_category,
        library::delete_category,
        library::set_default_category,
        library::reorder_categories,
        library::create_regex_rule,
        library::update_regex_rule,
        library::delete_regex_rule,
        library::reset_regex_rules_to_defaults,
        library::move_anime_to_category,
        library::list_episodes,
        library::list_root_video_files,
        library::delete_anime_files,
        library::delete_episode_files,
        library::clear_anime_local_data,
        library::validate_file_renames,
        library::rename_files,
        library::rename_anime,
        library::open_anime_episode_folder,
        library::open_episode_folder,
        library::get_matching_detection_rule_name,
        library::set_anime_tracker_offset,
        library::set_anime_custom_thumbnail_path,
        library::override_anime_progress,
        library::get_min_position_seconds_to_persist,
        library::save_episode_progress,
        library::rescan_library,
        library::get_local_data_stats,
        library::clean_local_data,
        library_ops::library_ops_get_snapshot,
        library_ops::library_ops_request_delete_anime,
        library_ops::library_ops_request_delete_episode,
        library_ops::library_ops_request_clean_local_data,
        library_ops::library_ops_request_rescan,
        library_ops::library_ops_request_local_data_stats_refresh,
        library::set_skip_op_ed,
        library::set_auto_op_ed_detect,
        library::set_dont_skip_first_episode_op_ed,
        library::set_clean_unused_scrub_sprites,
        op_ed::reset_anime_op_ed_analysis_cmd,
        op_ed::get_anime_op_ed_summary_cmd,
        anilist::get_anilist_auth_state,
        anilist::set_anilist_client_id,
        anilist::get_anilist_login_url,
        anilist::complete_anilist_login,
        anilist::logout_anilist,
        anilist::search_anilist_anime,
        anilist::link_anime_anilist,
        anilist::unlink_anime_anilist,
        anilist::get_anilist_cover_image,
        anilist::sync_anilist_episode_progress,
        anilist::get_anilist_media_status,
        anilist::set_anilist_media_progress,
        anilist::apply_anilist_progress_to_local,
        anilist::set_anilist_media_score,
        thumbnails::get_file_thumbnail,
        scrub_preview::get_scrub_sprite_if_ready_cmd,
        scrub_preview::scrub_sprite_is_cached_cmd,
        jobs::jobs_get_snapshot,
        jobs::jobs_set_max_parallel,
        jobs::jobs_set_type_max_parallel,
        jobs::jobs_cancel,
        jobs::jobs_cancel_all,
        jobs::jobs_enqueue_scrub_sprite,
        jobs::jobs_enqueue_episode_page_scrub_sprites,
        jobs::jobs_enqueue_episode_page_op_ed,
        jobs::jobs_enqueue_op_ed_detect,
        jobs::jobs_enqueue_op_ed_chroma_for_anime,
        jobs::jobs_enqueue_op_ed_chroma_for_episode,
        jobs::jobs_set_job_priority,
        jobs::jobs_set_scrub_sprite_priority_for_paths,
        jobs::jobs_set_op_ed_detect_priority_for_anime,
        jobs::jobs_set_op_ed_chroma_priority_for_anime,
        jobs::jobs_set_op_ed_chroma_priority_for_episodes,
        mpv_init,
        mpv_load,
        mpv_cycle_pause,
        mpv_set_pause,
        mpv_get_tracks,
        mpv_select_audio_track,
        mpv_select_subtitle_track,
        mpv_add_subtitle_file,
        track_prefs::apply_saved_track_prefs,
        track_prefs::save_track_prefs,
        mpv_get_video_geometry,
        mpv_get_time_pos,
        mpv_get_playback_end_state,
        mpv_seek,
        mpv_seek_relative,
        mpv_set_layout,
        mpv_set_preview_rect,
        mpv_clear_preview_rect,
        mpv_set_volume,
        mpv_stop,
        op_ed::list_manual_op_ed_templates_cmd,
        op_ed::count_manual_op_ed_templates_cmd,
        op_ed::save_manual_op_ed_template_cmd,
        op_ed::update_manual_op_ed_template_cmd,
        op_ed::delete_manual_op_ed_template_cmd,
        op_ed::probe_video_fps_cmd,
        op_ed::probe_video_duration_cmd,
        jobs::prepare_manual_op_ed_rematch_cmd,
        export::export_get_settings,
        export::progress::sync_progress,
        export::export_set_destination,
        export::export_set_skip_watched,
        export::export_plan,
        export::export_start,
        export::export_retry,
        export::export_cancel,
        export::export_get_status,
    ]);

    let result = builder.build(tauri::generate_context!()).map(|app| {
        app.run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                phone::shut_down(app);
            }
        })
    });
    // Simultaneous launches can reach CEF before the primary owns its D-Bus name.
    #[cfg(target_os = "linux")]
    if result.is_err()
        && cef::get_exit_code()
            == cef::sys::cef_resultcode_t::CEF_RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED as i32
    {
        return;
    }
    result.expect("error while running tauri application");
}

/// Run the same fingerprint and detection passes as the desktop without opening a window.
pub fn detect_mobile_series(id: i64) -> Result<(), String> {
    let db = db::AppDatabase::open_portable()?;
    let (episodes, incremental) = db.with_conn(|conn| {
        let episodes = op_ed::list_anime_episodes(conn, id)?;
        if episodes.len() < 2 {
            return Err("At least two episodes are required".into());
        }
        let mut query = conn.prepare(
            "SELECT r.path FROM episodes e JOIN root_folders r ON r.id=e.root_folder_id
             JOIN anime a ON a.id=e.anime_id WHERE e.id=? AND e.pending_delete=0 AND a.pending_delete=0",
        ).map_err(|e| e.to_string())?;
        for ep in &episodes {
            let root: String = query.query_row([ep.id], |r| r.get(0)).map_err(|e| e.to_string())?;
            let path = std::fs::canonicalize(&ep.path).map_err(|e| e.to_string())?;
            if !path.is_file() || !path.starts_with(std::fs::canonicalize(root).map_err(|e| e.to_string())?) {
                return Err("Episode unavailable".into());
            }
        }
        Ok((episodes, op_ed::anime_redetect_full_pass_only(conn, id)?))
    })?;
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let ids: Vec<_> = episodes.iter().map(|ep| ep.id).collect();
    for (index, ep) in episodes.iter().enumerate() {
        println!("Fingerprinting {}/{}", index + 1, episodes.len());
        op_ed::run_episode_chroma_fingerprint(ep, &cancel, |_, _, _| {})?;
    }
    for plan in op_ed::plan_op_ed_detect_jobs(&ids, incremental) {
        println!("{}", plan.batch_name);
        op_ed::run_op_ed_detect_job(&db, id, &plan.episode_ids, plan.options, &cancel, |_, _, _| {})?;
    }
    Ok(())
}
