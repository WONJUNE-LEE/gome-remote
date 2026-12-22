//! The app's own Tailscale node: the gome-remote-tsnet helper (tsnet/ in the repository; its
//! main.go describes the protocol) and the loopback listener the window uses as its proxy.

use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, TcpListener},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};
use url::Url;

const RESTART_DELAY: Duration = Duration::from_secs(3);

/// The node as the helper reports it; `state` is a Tailscale state or "Error".
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Node {
    pub state: String,
    pub auth_url: String,
    pub proxy_port: u16,
    pub error: String,
}

type OnState = Box<dyn Fn(&Node) + Send + Sync>;
type Relay = oneshot::Sender<Result<u16, String>>;

struct Inner {
    state_dir: PathBuf,
    on_state: OnState,
    node: Mutex<Node>,
    /// The gateway as host:port, "" until the helper is first wanted.
    target: Mutex<String>,
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    relays: Mutex<HashMap<u64, Relay>>,
    last_relay: AtomicU64,
    /// Changes when the proxy's open connections must end.
    cut: watch::Sender<()>,
}

#[derive(Clone)]
pub struct Tailnet(Arc<Inner>);

impl Tailnet {
    pub fn new(state_dir: PathBuf, on_state: impl Fn(&Node) + Send + Sync + 'static) -> Self {
        Tailnet(Arc::new(Inner {
            state_dir,
            on_state: Box::new(on_state),
            node: Mutex::new(Node {
                state: "Starting".into(),
                ..Node::default()
            }),
            target: Mutex::default(),
            child: Mutex::default(),
            stdin: Mutex::default(),
            relays: Mutex::default(),
            last_relay: AtomicU64::new(0),
            cut: watch::Sender::new(()),
        }))
    }

    pub fn node(&self) -> Node {
        self.0.node.lock().unwrap().clone()
    }

    pub fn running(&self) -> bool {
        self.node().state == "Running"
    }

    /// Starts the node, or points a running one at another gateway.
    pub fn open(&self, gateway: &str) {
        let Ok(url) = Url::parse(gateway) else { return };
        let Some(host) = url.host_str() else { return };
        let next = format!("{host}:{}", url.port_or_known_default().unwrap_or(443));
        let mut target = self.0.target.lock().unwrap();
        let started = !target.is_empty();
        *target = next.clone();
        drop(target);
        if started {
            self.send(json!({ "gateway": next }));
        } else {
            let this = self.clone();
            std::thread::spawn(move || this.supervise());
        }
    }

    /// Signs the node out; its state then asks for a new login.
    pub fn logout(&self) {
        self.send(json!({ "logout": true }));
        // Kept-alive connections belong to the old account's node address.
        self.0.cut.send_replace(());
    }

    /// Opens the UDP relay to a tailnet address and resolves its loopback port. There is one
    /// relay: a new one replaces the last.
    pub async fn relay(&self, ip: &str, port: u16) -> Result<u16, String> {
        if !self.running() {
            return Err("The Tailscale node is not running.".into());
        }
        let id = self.0.last_relay.fetch_add(1, Ordering::Relaxed) + 1;
        let (answer, answered) = oneshot::channel();
        self.0.relays.lock().unwrap().insert(id, answer);
        self.send(json!({ "id": id, "ip": ip, "port": port }));
        answered
            .await
            .unwrap_or_else(|_| Err("The Tailscale node stopped.".into()))
    }

    /// Ends the helper for good: an installer is about to replace its program.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn stop_for_install(&self) {
        if let Some(mut child) = self.0.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// The window's proxy. A WebView's proxy cannot change after it is created and the
    /// helper has a new port at each start, so the window talks to this listener, which
    /// copies to wherever the helper is now.
    pub fn serve(&self, listener: TcpListener) {
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            listener
                .set_nonblocking(true)
                .expect("non-blocking listener");
            let listener = tokio::net::TcpListener::from_std(listener).expect("tokio listener");
            loop {
                let Ok((mut window, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let port = this.node().proxy_port;
                if port == 0 {
                    continue;
                }
                let mut cut = this.0.cut.subscribe();
                tauri::async_runtime::spawn(async move {
                    let helper = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port));
                    let Ok(mut helper) = helper.await else { return };
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut window, &mut helper) => {}
                        _ = cut.changed() => {}
                    }
                });
            }
        });
    }

    fn send(&self, message: Value) {
        if let Some(stdin) = self.0.stdin.lock().unwrap().as_mut() {
            // A helper that is gone is dealt with where its stdout ends.
            let _ = writeln!(stdin, "{message}");
        }
    }

    fn update(&self, node: Node) {
        *self.0.node.lock().unwrap() = node.clone();
        (self.0.on_state)(&node);
    }

    fn failed(&self, error: String) {
        self.update(Node {
            state: "Error".into(),
            error,
            ..Node::default()
        });
    }

    fn receive(&self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let Some(id) = message["id"].as_u64() else {
            if let Ok(node) = serde_json::from_value(message) {
                self.update(node);
            }
            return;
        };
        if let Some(relay) = self.0.relays.lock().unwrap().remove(&id) {
            let _ = relay.send(match message["error"].as_str() {
                Some(error) => Err(error.into()),
                None => Ok(message["port"].as_u64().unwrap_or_default() as u16),
            });
        }
    }

    /// Runs the helper and starts it again when it ends. It ends by itself when the app does:
    /// its stdin closes.
    fn supervise(&self) {
        loop {
            match spawn() {
                Err(error) => self.failed(error.to_string()),
                Ok(mut child) => {
                    let stdout = child.stdout.take().expect("piped");
                    let mut stdin = child.stdin.take().expect("piped");
                    *self.0.child.lock().unwrap() = Some(child);
                    let hostname = gethostname::gethostname();
                    // The config is the helper's first line, and no change of gateway may
                    // fall between reading it and the helper taking more lines.
                    let target = self.0.target.lock().unwrap();
                    let _ = writeln!(
                        stdin,
                        "{}",
                        json!({
                            "stateDir": self.0.state_dir,
                            "hostname": node_name(&hostname.to_string_lossy()),
                            "gateway": *target,
                        })
                    );
                    *self.0.stdin.lock().unwrap() = Some(stdin);
                    drop(target);
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        self.receive(&line);
                    }
                    let Some(mut child) = self.0.child.lock().unwrap().take() else {
                        return; // stopped
                    };
                    let status = child.wait();
                    // An error the helper reported says more than the exit status.
                    if self.node().state != "Error" {
                        let status = status.map(|s| s.to_string()).unwrap_or_default();
                        self.failed(format!("gome-remote-tsnet: {status}"));
                    }
                    self.0.relays.lock().unwrap().clear();
                }
            }
            std::thread::sleep(RESTART_DELAY);
        }
    }
}

/// The helper sits next to the app's own program.
fn spawn() -> std::io::Result<Child> {
    let program = std::env::current_exe()?
        .with_file_name(format!("gome-remote-tsnet{}", std::env::consts::EXE_SUFFIX));
    let mut command = Command::new(program);
    command.stdin(Stdio::piped()).stdout(Stdio::piped());
    #[cfg(windows)]
    {
        // Without both, the helper gets a console window.
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
        command.stderr(Stdio::null());
    }
    command.spawn()
}

/// The name this device's node gets in the tailnet: gome-remote-<computer name>.
fn node_name(hostname: &str) -> String {
    let label = hostname.split('.').next().unwrap_or_default();
    let mut name = String::from("gome-remote-");
    for c in label.chars().map(|c| c.to_ascii_lowercase()) {
        if c.is_ascii_alphanumeric() {
            name.push(c);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    name.truncate(63);
    name.trim_end_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_names_are_the_electron_apps() {
        assert_eq!(node_name("My_PC.local"), "gome-remote-my-pc");
        assert_eq!(node_name("--x--"), "gome-remote-x");
        assert_eq!(node_name(""), "gome-remote");
        assert_eq!(node_name(&"a".repeat(80)).len(), 63);
    }
}
