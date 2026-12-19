//! Linux: MPRIS (`org.mpris.MediaPlayer2`) so the desktop sees libmpv playback as a
//! media player. libmpv's audio goes straight to PipeWire/PulseAudio with no player
//! registration, so media keys (`playerctl play-pause`), shell media widgets and
//! notification-area controls otherwise never find the app.
//!
//! The mpv event-loop thread reports state with [`set_playback`]; commands from the
//! bus go to the frontend as `media://command` (`play`, `pause`, `play-pause`,
//! `next`, `previous`), which the visible player handles like its own hotkeys.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Emitter};
use zbus::interface;
use zbus::zvariant::{ObjectPath, OwnedValue, Value};

const BUS_NAME: &str = "org.mpris.MediaPlayer2.anime_player";
const PATH: &str = "/org/mpris/MediaPlayer2";
const TRACK_ID: &str = "/com/animeplayer/app/track";
pub const COMMAND_EVENT: &str = "media://command";

#[derive(Clone, Default, PartialEq)]
struct Playback {
    loaded: bool,
    paused: bool,
    title: Option<String>,
}

impl Playback {
    fn status(&self) -> &'static str {
        match (self.loaded, self.paused) {
            (false, _) => "Stopped",
            (true, true) => "Paused",
            (true, false) => "Playing",
        }
    }

    fn metadata(&self) -> HashMap<String, OwnedValue> {
        let mut map = HashMap::new();
        if !self.loaded {
            let none = ObjectPath::from_static_str_unchecked("/org/mpris/MediaPlayer2/TrackList/NoTrack");
            if let Ok(value) = OwnedValue::try_from(Value::from(none)) {
                map.insert("mpris:trackid".into(), value);
            }
            return map;
        }
        let id = ObjectPath::from_static_str_unchecked(TRACK_ID);
        if let Ok(value) = OwnedValue::try_from(Value::from(id)) {
            map.insert("mpris:trackid".into(), value);
        }
        if let Some(title) = &self.title {
            if let Ok(value) = OwnedValue::try_from(Value::from(title.as_str())) {
                map.insert("xesam:title".into(), value);
            }
        }
        map
    }
}

static CONNECTION: OnceLock<zbus::Connection> = OnceLock::new();
static LATEST: Mutex<Option<Playback>> = Mutex::new(None);

struct Root(AppHandle);

#[interface(name = "org.mpris.MediaPlayer2")]
impl Root {
    fn raise(&self) {
        crate::app_lifecycle::show_main_window(&self.0);
    }

    fn quit(&self) {}

    #[zbus(property)]
    fn can_quit(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn can_raise(&self) -> bool {
        true
    }

    #[zbus(property)]
    fn has_track_list(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn identity(&self) -> &str {
        "Anime Player"
    }

    #[zbus(property)]
    fn desktop_entry(&self) -> &str {
        "anime-player"
    }

    #[zbus(property)]
    fn supported_uri_schemes(&self) -> Vec<String> {
        Vec::new()
    }

    #[zbus(property)]
    fn supported_mime_types(&self) -> Vec<String> {
        Vec::new()
    }
}

struct Player {
    app: AppHandle,
    playback: Playback,
}

impl Player {
    fn send(&self, command: &str) {
        let _ = self.app.emit(COMMAND_EVENT, command);
    }
}

#[interface(name = "org.mpris.MediaPlayer2.Player")]
impl Player {
    fn play_pause(&self) {
        self.send("play-pause");
    }

    fn play(&self) {
        self.send("play");
    }

    fn pause(&self) {
        self.send("pause");
    }

    fn stop(&self) {
        self.send("pause");
    }

    fn next(&self) {
        self.send("next");
    }

    fn previous(&self) {
        self.send("previous");
    }

    fn seek(&self, _offset: i64) {}

    fn set_position(&self, _track_id: ObjectPath<'_>, _position: i64) {}

    fn open_uri(&self, _uri: &str) {}

    #[zbus(property)]
    fn playback_status(&self) -> &str {
        self.playback.status()
    }

    #[zbus(property)]
    fn metadata(&self) -> HashMap<String, OwnedValue> {
        self.playback.metadata()
    }

    #[zbus(property)]
    fn rate(&self) -> f64 {
        1.0
    }

    #[zbus(property)]
    fn minimum_rate(&self) -> f64 {
        1.0
    }

    #[zbus(property)]
    fn maximum_rate(&self) -> f64 {
        1.0
    }

    #[zbus(property)]
    fn can_go_next(&self) -> bool {
        self.playback.loaded
    }

    #[zbus(property)]
    fn can_go_previous(&self) -> bool {
        self.playback.loaded
    }

    #[zbus(property)]
    fn can_play(&self) -> bool {
        self.playback.loaded
    }

    #[zbus(property)]
    fn can_pause(&self) -> bool {
        self.playback.loaded
    }

    #[zbus(property)]
    fn can_seek(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn can_control(&self) -> bool {
        true
    }
}

/// Registers the MPRIS player on the session bus. Failures are logged and ignored.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let result = async {
            let root = Root(app.clone());
            let player = Player {
                app,
                playback: Playback::default(),
            };
            zbus::connection::Builder::session()?
                .name(BUS_NAME)?
                .serve_at(PATH, root)?
                .serve_at(PATH, player)?
                .build()
                .await
        }
        .await;
        match result {
            Ok(connection) => {
                let _ = CONNECTION.set(connection);
                publish().await;
            }
            Err(error) => crate::crash_log::log("WARN", &format!("MPRIS registration: {error}")),
        }
    });
}

/// Called from the mpv event-loop thread whenever playback state changes.
pub fn set_playback(loaded: bool, paused: bool, title: Option<String>) {
    let next = Playback {
        loaded,
        paused,
        title: if loaded { title } else { None },
    };
    {
        let Ok(mut latest) = LATEST.lock() else {
            return;
        };
        if latest.as_ref() == Some(&next) {
            return;
        }
        *latest = Some(next);
    }
    if CONNECTION.get().is_some() {
        tauri::async_runtime::spawn(publish());
    }
}

/// Pushes the latest state to the bus. Tasks may run out of order, but each one
/// publishes whatever is newest, so the bus ends on the final state.
async fn publish() {
    let Some(connection) = CONNECTION.get() else {
        return;
    };
    let Some(playback) = LATEST.lock().ok().and_then(|latest| latest.clone()) else {
        return;
    };
    let Ok(iface) = connection.object_server().interface::<_, Player>(PATH).await else {
        return;
    };
    {
        let mut player = iface.get_mut().await;
        if player.playback == playback {
            return;
        }
        player.playback = playback;
    }
    let player = iface.get().await;
    let emitter = iface.signal_emitter();
    let _ = player.playback_status_changed(emitter).await;
    let _ = player.metadata_changed(emitter).await;
    let _ = player.can_play_changed(emitter).await;
    let _ = player.can_pause_changed(emitter).await;
    let _ = player.can_go_next_changed(emitter).await;
    let _ = player.can_go_previous_changed(emitter).await;
}
