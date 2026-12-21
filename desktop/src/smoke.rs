//! `--smoke-test`: a throwaway data directory, no address, no network. The window stays
//! hidden on the address page; exit 0 only if the page and both bridges are as expected,
//! and always within 60 seconds.

use std::{process::exit, sync::mpsc, time::Duration};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::app::{self, Shared};

/// Runs in the page until it has an answer.
const PROBE: &str = r#"
if (!window.__smokeStarted && document.readyState === "complete" && window.desktopSetup) {
  window.__smokeStarted = true;
  const kinds = (object) =>
    Object.fromEntries(Object.entries(object).map(([name, value]) => [name, typeof value === "function" ? "function" : value]));
  (async () => {
    try {
      window.__smoke = {
        page: location.href.split(/[?#]/)[0],
        title: document.title,
        desktop: kinds(window.desktop),
        setup: kinds(window.desktopSetup),
        address: await window.desktopSetup.current(),
        node: await window.desktopSetup.node(),
        maximized: typeof (await new Promise((done) => window.desktop.onMaximizedChange(done))),
        gatewayCall: await window.desktop.fullscreenState().then(String, (error) => error.message),
        buttons: document.getElementById("window-buttons")?.hidden === false,
      };
    } catch (error) {
      window.__smoke = { error: String(error) };
    }
  })();
}
window.__smoke ?? null
"#;

pub fn deadline() {
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(55));
        eprintln!("Desktop smoke test timed out.");
        exit(1);
    });
}

fn expected() -> Value {
    let mac = cfg!(target_os = "macos");
    let functions = |names: &str| -> serde_json::Map<String, Value> {
        names
            .split_whitespace()
            .map(|name| (name.to_string(), json!("function")))
            .collect()
    };
    let mut desktop = functions(
        "windowControl onMaximizedChange fullscreen fullscreenState onFullscreenChange \
         viewerState onViewerAction readClipboard writeClipboard keyCapture onCapturedKey \
         mediaRelay openSetup updateState checkUpdate restartUpdate onUpdateReady",
    );
    desktop.insert("bridgeVersion".into(), json!(7));
    desktop.insert(
        "titleBar".into(),
        json!(if mac { "inset" } else { "buttons" }),
    );
    desktop.insert("keyCaptureSupported".into(), json!(cfg!(windows)));
    let page = if cfg!(windows) {
        "http://tauri.localhost/setup.html"
    } else {
        "tauri://localhost/setup.html"
    };
    json!({
        "page": page,
        "title": "Gome Remote",
        "desktop": desktop,
        "setup": functions("current save retry node login logout onNode"),
        "address": "",
        "node": null,
        "maximized": "boolean",
        "gatewayCall": "Untrusted origin.",
        "buttons": !mac,
    })
}

pub fn run(app: AppHandle) {
    std::thread::spawn(move || {
        let state = loop {
            std::thread::sleep(Duration::from_millis(200));
            let Some(window) = app::main_window(&app) else {
                continue;
            };
            let (answer, answered) = mpsc::channel();
            let asked = window.eval_with_callback(PROBE, move |result| {
                let _ = answer.send(result);
            });
            if asked.is_err() {
                continue;
            }
            let Ok(result) = answered.recv_timeout(Duration::from_secs(5)) else {
                continue;
            };
            match serde_json::from_str::<Value>(&result) {
                Ok(state) if !state.is_null() => break state,
                _ => continue,
            }
        };
        println!("{state}");
        #[cfg(target_os = "macos")]
        print_traffic_lights(&app);
        let _ = std::fs::remove_dir_all(&app.state::<Shared>().dir);
        if state != expected() {
            eprintln!(
                "The address page or the bridge is not as expected: {}",
                expected()
            );
            exit(1);
        }
        exit(0);
    });
}

/// Where the Mac's close button sits, measured from the top of the window: the page's bar is
/// 40px high.
#[cfg(target_os = "macos")]
fn print_traffic_lights(app: &AppHandle) {
    use objc2_app_kit::{NSWindow, NSWindowButton};
    let Some(window) = app::main_window(app) else {
        return;
    };
    let (measured, report) = mpsc::channel();
    let _ = window.clone().run_on_main_thread(move || {
        let Ok(pointer) = window.ns_window() else {
            return;
        };
        let ns_window = unsafe { &*pointer.cast::<NSWindow>() };
        if let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) {
            let rect = close.convertRect_toView(close.bounds(), None);
            let top = ns_window.frame().size.height - (rect.origin.y + rect.size.height);
            let _ = measured.send(format!(
                "traffic lights: left {} top {top} size {}x{}",
                rect.origin.x, rect.size.width, rect.size.height
            ));
        }
    });
    if let Ok(line) = report.recv_timeout(Duration::from_secs(5)) {
        println!("{line}");
    }
}
