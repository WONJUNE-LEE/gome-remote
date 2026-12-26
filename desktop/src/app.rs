//! The window and where it goes: the address page or the gateway.

use std::{
    net::{Ipv4Addr, TcpListener},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};

use serde_json::{json, Value};
use tauri::{
    ipc::CapabilityBuilder,
    webview::{NewWindowResponse, PageLoadEvent, PermissionResponse},
    window::Color,
    AppHandle, DeviceEventFilter, Manager, RunEvent, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};
use url::Url;

use crate::{
    address, bridge, clipboard::Clipboard, files::Files, menu, size, smoke, tailnet, updater,
};

const WINDOW: &str = "main";

pub struct Shared {
    /// Electron's userData directory, so an installed app keeps its address and node key.
    pub dir: PathBuf,
    gateway: Mutex<String>,
    /// The address page is what the window shows or is loading.
    pub on_setup: AtomicBool,
    /// Counts what the window was last told to show; an older reachability check gives up.
    attempt: AtomicU64,
    node_running: AtomicBool,
    pub tailnet: tailnet::Tailnet,
    proxy: Url,
    pub viewer: Mutex<menu::Viewer>,
    pub updater: updater::Updater,
    pub clipboard: Clipboard,
    pub files: Files,
    /// (full screen, maximised) as the page last heard it.
    window_state: Mutex<(bool, bool)>,
    /// What the next start opens the window at.
    size: Mutex<size::Size>,
    #[cfg(windows)]
    capture: Mutex<Option<crate::hook::Hook>>,
}

impl Shared {
    pub fn gateway(&self) -> String {
        self.gateway.lock().unwrap().clone()
    }
}

pub fn run(smoke: bool) {
    if smoke {
        smoke::deadline();
    }
    // With tao's raw input registration, a low-level keyboard hook in the same process is
    // not called while the window has the focus.
    let mut builder = tauri::Builder::default().device_event_filter(DeviceEventFilter::Always);
    // One app per data directory: two would run two nodes on the same state. A second start
    // only brings the first window to the front.
    if !smoke {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window(WINDOW) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![bridge::desktop_call])
        .on_menu_event(|app, event| menu::clicked(app, event.id().as_ref()))
        .on_window_event(window_event)
        .setup(move |app| setup(app.handle(), smoke))
        .build(tauri::generate_context!())
        .expect("Gome Remote did not start")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let shared = app.state::<Shared>();
                shared.size.lock().unwrap().save(&shared.dir);
                updater::install_on_quit(app);
            }
        });
}

fn setup(app: &AppHandle, smoke: bool) -> Result<(), Box<dyn std::error::Error>> {
    let dir = if smoke {
        std::env::temp_dir().join(format!("gome-remote-smoke-{}", std::process::id()))
    } else {
        app.path().config_dir()?.join("gome-remote")
    };
    let gateway = address::load(&dir.join("gateway.json"));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let proxy = Url::parse(&format!("http://{}", listener.local_addr()?))?;
    let handle = app.clone();
    let tailnet = tailnet::Tailnet::new(dir.join("tsnet"), move |node| node_changed(&handle, node));
    tailnet.serve(listener);
    if !gateway.is_empty() {
        allow(app, &gateway)?;
    }
    let size = size::Size::load(&dir);
    app.manage(Shared {
        dir: dir.clone(),
        gateway: Mutex::new(gateway),
        on_setup: AtomicBool::new(true),
        attempt: AtomicU64::new(0),
        node_running: AtomicBool::new(false),
        tailnet,
        proxy: proxy.clone(),
        viewer: Mutex::default(),
        updater: updater::Updater::default(),
        clipboard: Clipboard::default(),
        files: Files::default(),
        window_state: Mutex::default(),
        size: Mutex::new(size),
        #[cfg(windows)]
        capture: Mutex::default(),
    });
    let gateway = app.state::<Shared>().gateway();
    // The node takes a second or two, the window's WebView up to one: side by side.
    if on_tailnet(&gateway) {
        app.state::<Shared>().tailnet.open(&gateway);
    }
    // A development gateway is loopback, which WebKitGTK would send to the proxy too: a
    // window that starts with one has none.
    let proxy = (gateway.is_empty() || on_tailnet(&gateway)).then_some(proxy);
    window(app, proxy, size, smoke.then(|| dir.join("webview")))?;
    if smoke {
        smoke::run(app.clone());
    } else {
        updater::start(app);
        open_gateway(app);
    }
    menu::set(app)?;
    Ok(())
}

fn window(
    app: &AppHandle,
    proxy: Option<Url>,
    size: size::Size,
    data: Option<PathBuf>,
) -> tauri::Result<()> {
    let handle = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("setup.html".into()))
        .title("Gome Remote")
        .inner_size(size.width, size.height)
        .min_inner_size(size::SMALLEST.0, size::SMALLEST.1)
        .maximized(size.maximized)
        // Never larger than the screen: its upper end is the window's only title bar.
        .prevent_overflow()
        .center()
        .visible(data.is_none())
        .initialization_script(bridge::script())
        // The window only ever shows the address page and the gateway's origin.
        .on_navigation(move |url| {
            let gateway = handle.state::<Shared>().gateway();
            let stay = is_setup(url) || is_origin(url, &gateway) || url.as_str() == "about:blank";
            if !stay {
                open_external(url.as_str());
            }
            stay
        })
        .on_new_window(|url, _| {
            open_external(url.as_str());
            NewWindowResponse::Deny
        })
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_page_load(|window, payload| {
            // A new document knows nothing of the last one's key capture and paste.
            if payload.event() == PageLoadEvent::Started {
                key_capture(window.app_handle(), false);
                if let Some(shared) = window.app_handle().try_state::<Shared>() {
                    shared.files.cancel();
                }
            }
        })
        .disable_drag_drop_handler();
    if let Some(proxy) = proxy {
        builder = builder.proxy_url(proxy);
    }
    if let Some(data) = data {
        builder = builder.data_directory(data);
    }
    // The page draws the title bar; on the Mac the traffic lights sit over its left end.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0));
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).shadow(true);
    }
    let window = builder.build()?;
    if let Ok(theme) = window.theme() {
        let _ = window.set_background_color(Some(background(theme)));
    }
    // Ctrl+R, F5, Ctrl+P, Ctrl+F and the rest are plain keys for the remote computer.
    #[cfg(windows)]
    window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows_core::Interface;
        let off = webview
            .controller()
            .CoreWebView2()
            .and_then(|core| core.Settings())
            .and_then(|settings| settings.cast::<ICoreWebView2Settings3>())
            .and_then(|settings| settings.SetAreBrowserAcceleratorKeysEnabled(false));
        if let Err(error) = off {
            eprintln!("Browser keys stay on: {error}");
        }
    })?;
    Ok(())
}

fn background(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(0x1d, 0x1f, 0x23, 0xff),
        _ => Color(0xff, 0xff, 0xff, 0xff),
    }
}

fn window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    match event {
        WindowEvent::Resized(_) => {
            publish_window(app);
            if let Some(shared) = app.try_state::<Shared>() {
                shared.size.lock().unwrap().follow(window);
            }
        }
        WindowEvent::ThemeChanged(theme) => {
            if let Some(window) = app.get_webview_window(WINDOW) {
                let _ = window.set_background_color(Some(background(*theme)));
            }
        }
        _ => {}
    }
}

/// Tells the page when the window entered or left full screen or the maximised state.
pub fn publish_window(app: &AppHandle) {
    let (Some(window), Some(shared)) = (app.get_webview_window(WINDOW), app.try_state::<Shared>())
    else {
        return;
    };
    let next = (
        window.is_fullscreen().unwrap_or(false),
        window.is_maximized().unwrap_or(false),
    );
    let last = std::mem::replace(&mut *shared.window_state.lock().unwrap(), next);
    if next.0 != last.0 {
        emit_gateway(app, "fullscreen", &next.0);
    }
    if next.1 != last.1 {
        emit_gateway(app, "maximized", &next.1);
    }
}

pub fn set_fullscreen(app: &AppHandle, on: bool) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        if window.is_fullscreen().unwrap_or(false) != on {
            let _ = window.set_fullscreen(on);
            publish_window(app);
        }
    }
}

pub fn toggle_fullscreen(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        set_fullscreen(app, !window.is_fullscreen().unwrap_or(false));
    }
}

/// The local address page: Tauri serves ui/ from its own scheme.
fn setup_page() -> Url {
    let base = if cfg!(windows) {
        "http://tauri.localhost/setup.html"
    } else {
        "tauri://localhost/setup.html"
    };
    Url::parse(base).expect("static URL")
}

pub fn is_setup(url: &Url) -> bool {
    let page = setup_page();
    url.scheme() == page.scheme() && url.host_str() == page.host_str() && url.path() == page.path()
}

pub fn is_origin(url: &Url, gateway: &str) -> bool {
    !gateway.is_empty() && url.origin().ascii_serialization() == gateway
}

/// A development gateway on http://127.0.0.1 does not use the node.
pub fn on_tailnet(gateway: &str) -> bool {
    gateway.starts_with("https:")
}

pub fn open_external(url: &str) {
    if url.starts_with("https://") || url.starts_with("http://") {
        let _ = open::that_detached(url);
    }
}

/// Sends an event to the page's bridge (bridge.js), only if it is the page it is meant for.
fn emit(app: &AppHandle, wanted: impl Fn(&Url) -> bool, name: &str, value: &impl serde::Serialize) {
    let Some(window) = app.get_webview_window(WINDOW) else {
        return;
    };
    if window.url().is_ok_and(|url| wanted(&url)) {
        let _ = window.eval(format!(
            "window.__desktopEvent?.({}, {})",
            json!(name),
            json!(value)
        ));
    }
}

pub fn emit_gateway(app: &AppHandle, name: &str, value: &impl serde::Serialize) {
    let gateway = app.state::<Shared>().gateway();
    emit(app, |url| is_origin(url, &gateway), name, value);
}

/// Lets pages of the gateway's origin call the bridge. Which of its calls they may make,
/// and whether the origin is still the gateway, is checked at each call (bridge.rs).
fn allow(app: &AppHandle, gateway: &str) -> tauri::Result<()> {
    app.add_capability(
        CapabilityBuilder::new(format!("gateway-{gateway}"))
            .local(false)
            .remote(gateway.to_string())
            .window(WINDOW)
            .permission("allow-desktop-call"),
    )
}

/// Saves a new address and opens it.
pub fn set_gateway(app: &AppHandle, gateway: &str) -> Result<(), String> {
    let shared = app.state::<Shared>();
    address::save(&shared.dir.join("gateway.json"), gateway).map_err(|e| e.to_string())?;
    if shared.gateway() != gateway {
        allow(app, gateway).map_err(|e| e.to_string())?;
        *shared.gateway.lock().unwrap() = gateway.to_string();
    }
    open_gateway(app);
    Ok(())
}

/// `reason`: "unreachable", or "change" for the person who asked for the address. Without one the
/// page shows what the node waits for.
pub fn show_setup(app: &AppHandle, reason: Option<&str>) {
    let shared = app.state::<Shared>();
    shared.attempt.fetch_add(1, Ordering::SeqCst);
    shared.on_setup.store(true, Ordering::SeqCst);
    // The address page has no viewer: close the menu entries, leave full screen and give
    // the keys back.
    menu::viewer(app, menu::Viewer::default());
    set_fullscreen(app, false);
    key_capture(app, false);
    let mut page = setup_page();
    if let Some(reason) = reason {
        page.query_pairs_mut().append_pair("reason", reason);
    }
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.navigate(page);
    }
}

/// Opens the gateway from the address page, which shows that it is on its way, or what the
/// node waits for: `node_changed` comes back here once it runs. A gateway that does not answer
/// leads to the address page again.
pub fn open_gateway(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let attempt = shared.attempt.fetch_add(1, Ordering::SeqCst) + 1;
    let gateway = shared.gateway();
    if gateway.is_empty() {
        return;
    }
    if on_tailnet(&gateway) {
        shared.tailnet.open(&gateway);
        if !shared.tailnet.running() {
            return;
        }
    }
    let client = client(app, Duration::from_secs(35));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let reachable = match client {
            Some(client) => reachable(&gateway, client).await,
            None => false,
        };
        let shared = app.state::<Shared>();
        if shared.attempt.load(Ordering::SeqCst) != attempt {
            return;
        }
        match Url::parse(&gateway) {
            Ok(url) if reachable => {
                // Before there is a window: `setup` comes back here when it has made it.
                if let Some(window) = app.get_webview_window(WINDOW) {
                    shared.on_setup.store(false, Ordering::SeqCst);
                    let _ = window.navigate(url);
                }
            }
            _ => show_setup(&app, Some("unreachable")),
        }
    });
}

/// The app's own way to the gateway: through the node, like the window.
pub fn client(app: &AppHandle, timeout: Duration) -> Option<reqwest::Client> {
    let shared = app.state::<Shared>();
    let builder = reqwest::Client::builder().timeout(timeout);
    let builder = if on_tailnet(&shared.gateway()) {
        builder.proxy(reqwest::Proxy::all(shared.proxy.as_str()).ok()?)
    } else {
        builder.no_proxy()
    };
    builder.build().ok()
}

/// Asks for the page before the window goes there: a gateway that is down is a failed
/// request, or an error status from Tailscale Serve.
async fn reachable(gateway: &str, client: reqwest::Client) -> bool {
    match client.get(gateway).send().await {
        Ok(response) => response.status().as_u16() < 400,
        Err(error) => {
            eprintln!("Gateway unreachable: {error}");
            false
        }
    }
}

/// What the address page may know about the node; the login URL stays here.
pub fn node_view(app: &AppHandle) -> Value {
    let shared = app.state::<Shared>();
    if !on_tailnet(&shared.gateway()) {
        return Value::Null;
    }
    let node = shared.tailnet.node();
    json!({ "state": node.state, "canLogin": !node.auth_url.is_empty(), "error": node.error })
}

fn node_changed(app: &AppHandle, node: &tailnet::Node) {
    let Some(shared) = app.try_state::<Shared>() else {
        return;
    };
    let running = node.state == "Running";
    let was_running = shared.node_running.swap(running, Ordering::SeqCst);
    if !on_tailnet(&shared.gateway()) {
        return;
    }
    let on_setup = shared.on_setup.load(Ordering::SeqCst);
    // The login expired behind an open page: nothing there works until it is renewed.
    if !on_setup && (node.state == "NeedsLogin" || node.state == "NeedsMachineAuth") {
        show_setup(app, None);
    }
    if on_setup {
        emit(app, is_setup, "node", &node_view(app));
        if running && !was_running {
            open_gateway(app);
        }
    }
}

/// Turns the Windows key capture on or off and answers whether it is as asked. Other systems
/// have none.
#[cfg(windows)]
pub fn key_capture(app: &AppHandle, on: bool) -> bool {
    let Some(shared) = app.try_state::<Shared>() else {
        return false;
    };
    let mut slot = shared.capture.lock().unwrap();
    if !on {
        slot.take();
        return true;
    }
    if slot.is_some() {
        return true;
    }
    let Some(window) = app.get_webview_window(WINDOW) else {
        return false;
    };
    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    // The hook must answer at once, so another thread talks to the page.
    let (keys, received) = std::sync::mpsc::channel();
    let handle = app.clone();
    std::thread::spawn(move || {
        for event in received {
            emit_gateway(&handle, "key", &event);
        }
    });
    *slot = crate::hook::Hook::start(hwnd.0 as isize, false, move |event| {
        let _ = keys.send(event);
    })
    .map_err(|error| eprintln!("Key capture failed: {error}"))
    .ok();
    slot.is_some()
}

#[cfg(not(windows))]
pub fn key_capture(_app: &AppHandle, _on: bool) -> bool {
    false
}

pub fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(WINDOW)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_address_page_and_the_gateway_origin_are_recognised() {
        let url = |u: &str| Url::parse(u).unwrap();
        let mut page = setup_page();
        assert!(is_setup(&page));
        page.set_query(Some("reason=unreachable"));
        assert!(is_setup(&page));
        for other in [
            "https://localhost/setup.html",
            "tauri://localhost/other.html",
            "file:///setup.html",
        ] {
            assert!(!is_setup(&url(other)), "{other}");
        }
        let gateway = "https://host.tailnet.ts.net:8450";
        assert!(is_origin(
            &url("https://host.tailnet.ts.net:8450/x?y"),
            gateway
        ));
        for other in [
            "https://host.tailnet.ts.net/",
            "http://host.tailnet.ts.net:8450/",
            "https://evil.example:8450/",
            "https://host.tailnet.ts.net.evil.example:8450/",
            "about:blank",
        ] {
            assert!(!is_origin(&url(other), gateway), "{other}");
        }
        assert!(!is_origin(&url("about:blank"), ""));
    }
}
