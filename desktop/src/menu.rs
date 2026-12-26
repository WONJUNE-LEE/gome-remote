//! The Mac's application menu. On Windows and Linux there is no menu: every entry lives in
//! the page.

use serde::Deserialize;
use serde_json::Value;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Manager,
};

use crate::{
    app::{self, Shared},
    updater,
};

/// "auto" follows the window size; it is the default and comes first.
const RESOLUTIONS: [(&str, &str); 4] = [
    ("auto", "자동 (창 크기)"),
    ("1440x900", "1440 × 900"),
    ("1920x1080", "1920 × 1080"),
    ("2560x1440", "2560 × 1440"),
];

/// What the page shows.
#[derive(Clone, PartialEq, Deserialize)]
pub struct Viewer {
    open: bool,
    connected: bool,
    protocol: Option<String>,
    resolution: String,
}

impl Default for Viewer {
    fn default() -> Self {
        Viewer {
            open: false,
            connected: false,
            protocol: None,
            resolution: RESOLUTIONS[0].0.into(),
        }
    }
}

impl Viewer {
    pub fn parse(value: Value) -> Result<Self, String> {
        serde_json::from_value::<Viewer>(value)
            .ok()
            .filter(|v| {
                matches!(v.protocol.as_deref(), None | Some("rdp" | "vnc" | "agent"))
                    && RESOLUTIONS.iter().any(|(size, _)| *size == v.resolution)
            })
            .ok_or_else(|| "Invalid viewer state.".into())
    }
}

/// Follows what the page shows: which entries make sense for it.
pub fn viewer(app: &AppHandle, viewer: Viewer) {
    let shared = app.state::<Shared>();
    let changed = {
        let mut last = shared.viewer.lock().unwrap();
        let changed = *last != viewer;
        *last = viewer;
        changed
    };
    if changed {
        if let Err(error) = set(app) {
            eprintln!("Menu not updated: {error}");
        }
    }
}

/// Builds the whole menu from the current state; nothing elsewhere than on the Mac.
pub fn set(app: &AppHandle) -> tauri::Result<()> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let shared = app.state::<Shared>();
    let viewer = shared.viewer.lock().unwrap().clone();
    let item = |id: &str, label: &str, enabled: bool| {
        MenuItem::with_id(app, id, label, enabled, None::<&str>)
    };
    let separator = || PredefinedMenuItem::separator(app);
    let connected = viewer.open && viewer.connected;

    let application = Submenu::with_items(
        app,
        "Gome Remote",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &separator()?,
            &PredefinedMenuItem::services(app, None)?,
            &separator()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &separator()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    // On macOS the text fields' Command+C, V, X, A and Z exist only as Edit menu items.
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &separator()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[&MenuItem::with_id(
            app,
            "fullscreen",
            "전체 화면",
            true,
            Some("F11"),
        )?],
    )?;

    let resolution = Submenu::with_id(
        app,
        "resolution",
        "해상도",
        connected && matches!(viewer.protocol.as_deref(), Some("rdp" | "agent")),
    )?;
    for (size, label) in RESOLUTIONS {
        resolution.append(&CheckMenuItem::with_id(
            app,
            format!("resolution:{size}"),
            label,
            true,
            size == viewer.resolution,
            None::<&str>,
        )?)?;
    }
    let remote = Submenu::with_items(
        app,
        "원격",
        true,
        &[
            &resolution,
            &item("text-input", "텍스트 입력", connected)?,
            &item("paste-clipboard", "클립보드 붙여넣기", connected)?,
            &item("reconnect", "다시 연결", viewer.open && !viewer.connected)?,
            &item("disconnect", "연결 끊기", viewer.open)?,
            &separator()?,
            &item("change-server", "서버 주소 바꾸기", true)?,
        ],
    )?;
    if shared
        .updater
        .enabled
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        remote.append(&separator()?)?;
        remote.append(&item("check-update", "업데이트 확인", true)?)?;
        let ready = shared.updater.ready_version();
        if !ready.is_empty() {
            let label = format!("다시 시작해서 업데이트 (v{ready})");
            remote.append(&item("restart-update", &label, true)?)?;
        }
    }
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(
        app,
        &[&application, &edit, &view, &remote, &window],
    )?)?;
    Ok(())
}

pub fn clicked(app: &AppHandle, id: &str) {
    match id {
        "fullscreen" => app::toggle_fullscreen(app),
        "change-server" => app::show_setup(app, Some("change")),
        "check-update" => {
            tauri::async_runtime::spawn(updater::check_now(app.clone()));
        }
        "restart-update" => updater::restart(app),
        "text-input" | "paste-clipboard" | "reconnect" | "disconnect" => {
            app::emit_gateway(app, "viewer-action", &id)
        }
        _ if id.starts_with("resolution:") => app::emit_gateway(app, "viewer-action", &id),
        _ => {}
    }
}
