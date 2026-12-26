//! The one command behind window.desktop and window.desktopSetup (bridge.js). Every call
//! must come from the app's window while it shows the page the call is meant for: the
//! gateway's origin for the bridge, the local address page for the address.

use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use tauri::{Manager, WebviewWindow};
use url::Url;

use crate::{
    address,
    app::{self, Shared},
    clipboard, files, menu, updater,
};

/// The initialization script of the window's main frame.
pub fn script() -> String {
    format!(
        "(() => {{\n{}\nbridge({});\n}})();",
        include_str!("bridge.js"),
        json!(std::env::consts::OS)
    )
}

fn allowed(method: &str, url: &Url, gateway: &str) -> bool {
    let setup = app::is_setup(url);
    let remote = app::is_origin(url, gateway);
    match method {
        // The window buttons and F11 work on both pages.
        "windowControl" | "maximized" | "toggleFullscreen" => setup || remote,
        _ if method.starts_with("setup.") => setup,
        _ => remote,
    }
}

#[tauri::command]
pub async fn desktop_call(
    window: WebviewWindow,
    method: String,
    args: Option<Value>,
) -> Result<Value, String> {
    let app = window.app_handle();
    let shared = app.state::<Shared>();
    if window.label() != "main" {
        return Err("Untrusted sender.".into());
    }
    let url = window.url().map_err(|e| e.to_string())?;
    if !allowed(&method, &url, &shared.gateway()) {
        return Err("Untrusted origin.".into());
    }
    let args = args.unwrap_or_default();
    let invalid = |what: &str| format!("Invalid {what}.");
    Ok(match method.as_str() {
        "setup.current" => json!(shared.gateway()),
        "setup.save" => {
            let raw = args.as_str().ok_or("서버 주소를 입력해주세요.")?;
            let gateway = address::gateway_origin(raw)?;
            app::set_gateway(app, &gateway)?;
            json!({ "gateway": gateway })
        }
        "setup.retry" => {
            if shared.gateway().is_empty() {
                return Err("서버 주소를 먼저 입력해주세요.".into());
            }
            app::open_gateway(app);
            Value::Null
        }
        "setup.node" => app::node_view(app),
        "setup.login" => {
            let url = shared.tailnet.node().auth_url;
            if url.starts_with("https://") {
                app::open_external(&url);
            }
            Value::Null
        }
        "setup.logout" => {
            shared.tailnet.logout();
            Value::Null
        }
        // The Mac agent's media: the page talks to a loopback port and the node carries it
        // to the Mac. Null when the gateway is not reached through the node.
        "mediaRelay" => {
            let ip = args["address"].as_str();
            let port = args["port"].as_u64().filter(|p| (1..=65535).contains(p));
            let (Some(ip), Some(port)) = (ip, port) else {
                return Err(invalid("relay target"));
            };
            if app::on_tailnet(&shared.gateway()) {
                json!(shared.tailnet.relay(ip, port as u16).await?)
            } else {
                Value::Null
            }
        }
        "openSetup" => {
            app::show_setup(app, Some("change"));
            Value::Null
        }
        "fullscreen" => {
            let on = args.as_bool().ok_or_else(|| invalid("fullscreen state"))?;
            app::set_fullscreen(app, on);
            Value::Null
        }
        "toggleFullscreen" => {
            app::toggle_fullscreen(app);
            Value::Null
        }
        "fullscreenState" => json!(window.is_fullscreen().map_err(|e| e.to_string())?),
        "maximized" => json!(window.is_maximized().map_err(|e| e.to_string())?),
        "windowControl" => {
            match args.as_str() {
                Some("minimize") => window.minimize(),
                Some("toggle-maximize") if window.is_maximized().unwrap_or(false) => {
                    window.unmaximize()
                }
                Some("toggle-maximize") => window.maximize(),
                Some("close") => window.close(),
                Some("drag") => window.start_dragging(),
                _ => return Err(invalid("window action")),
            }
            .map_err(|e| e.to_string())?;
            Value::Null
        }
        "viewerState" => {
            menu::viewer(app, menu::Viewer::parse(args)?);
            Value::Null
        }
        "readClipboard" => {
            let focused = focused(&window);
            match shared.clipboard.files(focused) {
                Some(paths) => json!({
                    "ok": true, "text": "", "concealed": false, "files": shared.files.offer(clipboard::serial(), paths),
                }),
                None => shared.clipboard.read(focused),
            }
        }
        "sendFiles" => {
            let (Some(target), Some(id)) = (args["target"].as_str(), args["files"].as_str()) else {
                return Err(invalid("files"));
            };
            if !target
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(invalid("target"));
            }
            files::send(app, target, id, args["again"] == true).await
        }
        "cancelFiles" => {
            shared.files.cancel();
            Value::Null
        }
        "writeClipboard" => {
            let text = args["text"].as_str();
            let conceal = concealed_option(args.get("opts"));
            let (Some(text), Some(conceal)) = (text, conceal) else {
                return Err(invalid("clipboard text"));
            };
            shared.clipboard.write(focused(&window), text, conceal)
        }
        "updateState" => json!({
            "supported": shared.updater.enabled.load(Ordering::SeqCst),
            "ready": shared.updater.ready_version(),
        }),
        "checkUpdate" => {
            updater::check_now(app.clone()).await;
            Value::Null
        }
        "restartUpdate" => {
            updater::restart(app);
            Value::Null
        }
        "keyCapture" => {
            let on = args.as_bool().ok_or_else(|| invalid("key capture state"))?;
            json!(app::key_capture(app, on))
        }
        _ => return Err(invalid("call")),
    })
}

fn focused(window: &WebviewWindow) -> bool {
    window.is_focused().unwrap_or(false)
}

/// `opts` is absent or an object whose only member is an optional boolean `concealed`.
fn concealed_option(opts: Option<&Value>) -> Option<bool> {
    let Some(opts) = opts else {
        return Some(false);
    };
    let opts = opts.as_object()?;
    if opts.keys().any(|key| key != "concealed") {
        return None;
    }
    opts.get("concealed").map_or(Some(false), Value::as_bool)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_page_may_make_only_its_own_calls() {
        let url = |u: &str| Url::parse(u).unwrap();
        let gateway = "https://host.tailnet.ts.net:8450";
        let remote = url("https://host.tailnet.ts.net:8450/");
        let local = url(if cfg!(windows) {
            "http://tauri.localhost/setup.html"
        } else {
            "tauri://localhost/setup.html"
        });
        let foreign = url("https://evil.example/");
        for (method, on_gateway, on_setup) in [
            ("readClipboard", true, false),
            ("mediaRelay", true, false),
            ("sendFiles", true, false),
            ("keyCapture", true, false),
            ("setup.save", false, true),
            ("setup.login", false, true),
            ("windowControl", true, true),
            ("toggleFullscreen", true, true),
        ] {
            assert_eq!(allowed(method, &remote, gateway), on_gateway, "{method}");
            assert_eq!(allowed(method, &local, gateway), on_setup, "{method}");
            assert!(!allowed(method, &foreign, gateway), "{method}");
        }
    }

    #[test]
    fn clipboard_options() {
        assert_eq!(concealed_option(None), Some(false));
        assert_eq!(concealed_option(Some(&json!({}))), Some(false));
        assert_eq!(
            concealed_option(Some(&json!({ "concealed": true }))),
            Some(true)
        );
        for bad in [
            json!(null),
            json!(true),
            json!({ "concealed": 1 }),
            json!({ "x": 1 }),
        ] {
            assert_eq!(concealed_option(Some(&bad)), None, "{bad}");
        }
    }
}
