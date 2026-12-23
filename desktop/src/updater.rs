//! Updates from this repository's GitHub Releases. A new version is downloaded in the
//! background and installed when the user restarts for it or quits the app; the app never
//! restarts by itself (the user may be in a remote session). Only a check the user asked for
//! shows a dialog.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

use rfd::{AsyncMessageDialog, MessageLevel};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Result, Update, UpdaterExt};

use crate::{
    app::{self, Shared},
    menu,
};

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(30);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Default)]
pub struct Updater {
    /// Only an installed (release) app on Windows or the Mac updates itself.
    pub enabled: AtomicBool,
    ready: Mutex<Option<(Update, Vec<u8>)>>,
    downloading: tokio::sync::Mutex<()>,
    checking: AtomicBool,
}

impl Updater {
    /// The downloaded version waiting for a restart, or "".
    pub fn ready_version(&self) -> String {
        let ready = self.ready.lock().unwrap();
        ready
            .as_ref()
            .map(|(update, _)| update.version.clone())
            .unwrap_or_default()
    }
}

pub fn start(app: &AppHandle) {
    if cfg!(debug_assertions) || !cfg!(any(windows, target_os = "macos")) {
        return;
    }
    app.state::<Shared>()
        .updater
        .enabled
        .store(true, Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            if app.state::<Shared>().updater.ready_version().is_empty() {
                let found = match check(&app).await {
                    Ok(Some(update)) => download(&app, update).await,
                    Ok(None) => Ok(()),
                    Err(error) => Err(error),
                };
                if let Err(error) = found {
                    eprintln!("Update check failed: {error}");
                }
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

async fn check(app: &AppHandle) -> Result<Option<Update>> {
    let handle = app.clone();
    app.updater_builder()
        // Windows: the installer replaces the helper, so it ends before the app does.
        .on_before_exit(move || {
            handle.state::<Shared>().tailnet.stop_for_install();
            handle.cleanup_before_exit();
        })
        .build()?
        .check()
        .await
}

async fn download(app: &AppHandle, update: Update) -> Result<()> {
    let shared = app.state::<Shared>();
    let _one_at_a_time = shared.updater.downloading.lock().await;
    if !shared.updater.ready_version().is_empty() {
        return Ok(());
    }
    let bytes = update.download(|_, _| {}, || {}).await?;
    let version = update.version.clone();
    *shared.updater.ready.lock().unwrap() = Some((update, bytes));
    // The Mac menu and the page's settings menu offer the restart from now on.
    if let Err(error) = menu::set(app) {
        eprintln!("Menu not updated: {error}");
    }
    app::emit_gateway(app, "update-ready", &version);
    Ok(())
}

/// The check the user asked for (the page's settings menu, or the Mac menu).
pub async fn check_now(app: AppHandle) {
    let updater = &app.state::<Shared>().updater;
    if !updater.enabled.load(Ordering::SeqCst) || updater.checking.swap(true, Ordering::SeqCst) {
        return;
    }
    let ready = updater.ready_version();
    if !ready.is_empty() {
        notify(
            &app,
            MessageLevel::Info,
            &format!("v{ready} 업데이트를 이미 받았습니다."),
            "설정 메뉴의 '다시 시작해서 업데이트'로 지금 설치할 수 있습니다.",
        )
        .await;
    } else {
        match check(&app).await {
            Ok(Some(update)) => {
                let message = format!("v{}을(를) 내려받는 중입니다.", update.version);
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = download(&handle, update).await {
                        eprintln!("Update download failed: {error}");
                    }
                });
                notify(
                    &app,
                    MessageLevel::Info,
                    &message,
                    "다 받으면 설정 메뉴에 '다시 시작해서 업데이트'가 나타납니다. 앱을 닫을 때도 설치됩니다.",
                )
                .await;
            }
            Ok(None) => {
                let message = format!("최신 버전입니다 (v{}).", app.package_info().version);
                notify(&app, MessageLevel::Info, &message, "").await;
            }
            Err(error) => {
                eprintln!("Update check failed: {error}");
                notify(
                    &app,
                    MessageLevel::Error,
                    "업데이트를 확인하지 못했습니다.",
                    &error.to_string(),
                )
                .await;
            }
        }
    }
    updater.checking.store(false, Ordering::SeqCst);
}

async fn notify(app: &AppHandle, level: MessageLevel, message: &str, detail: &str) {
    // A Mac alert has a bold message over its detail; a Windows box has one text.
    let (title, description) = if cfg!(target_os = "macos") {
        (message, detail.to_string())
    } else {
        ("Gome Remote", format!("{message}\n\n{detail}"))
    };
    let mut dialog = AsyncMessageDialog::new()
        .set_level(level)
        .set_title(title)
        .set_description(description.trim_end());
    if let Some(window) = app::main_window(app) {
        dialog = dialog.set_parent(&window);
    }
    dialog.show().await;
}

pub fn restart(app: &AppHandle) {
    match install(app, true) {
        // On Windows the installer has already ended the app and starts it again.
        Some(Ok(())) => app.restart(),
        Some(Err(error)) => {
            eprintln!("Update not installed: {error}");
            tauri::async_runtime::spawn(install_failed(app.clone(), error.to_string()));
        }
        None => {}
    }
}

/// The download is used up: nothing offers the restart any more, and the next check gets it
/// again.
async fn install_failed(app: AppHandle, error: String) {
    if let Err(error) = menu::set(&app) {
        eprintln!("Menu not updated: {error}");
    }
    app::emit_gateway(&app, "update-ready", &"");
    // Windows: the helper was ended for the installer, so the app has to start again.
    let next = if cfg!(windows) {
        "앱을 다시 시작합니다. 설정 메뉴의 '업데이트 확인'으로 다시 받을 수 있습니다."
    } else {
        "설정 메뉴의 '업데이트 확인'으로 다시 받을 수 있습니다."
    };
    notify(
        &app,
        MessageLevel::Error,
        "업데이트를 설치하지 못했습니다.",
        &format!("{next}\n\n{error}"),
    )
    .await;
    if cfg!(windows) {
        app.restart();
    }
}

/// An update that was downloaded but not restarted for is installed as the app quits.
pub fn install_on_quit(app: &AppHandle) {
    if let Some(Err(error)) = install(app, false) {
        eprintln!("Update not installed: {error}");
    }
}

fn install(app: &AppHandle, restart: bool) -> Option<Result<()>> {
    let (update, bytes) = app
        .try_state::<Shared>()?
        .updater
        .ready
        .lock()
        .unwrap()
        .take()?;
    Some(update.restart_after_install(restart).install(bytes))
}
