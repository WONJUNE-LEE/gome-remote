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
         sendFiles cancelFiles onFileProgress mediaRelay openSetup updateState checkUpdate restartUpdate onUpdateReady",
    );
    desktop.insert("bridgeVersion".into(), json!(8));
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
