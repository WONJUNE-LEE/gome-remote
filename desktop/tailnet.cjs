// The app's own Tailscale node: the gome-remote-tsnet helper process (tsnet/ in the
// repository; its main.go describes the protocol). The window reaches the gateway through
// the helper's loopback proxy, so the device needs no Tailscale of its own.
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const RESTART_DELAY_MS = 3000;

// The name this device's node gets in the tailnet: gome-remote-<computer name>.
function nodeName(hostname) {
  const name = hostname
    .split(".")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  return `gome-remote-${name}`.slice(0, 63).replace(/-+$/, "");
}

// Sends only the gateway's host to the helper's proxy; everything else stays direct.
function proxyFor(gateway, port) {
  const host = JSON.stringify(new URL(gateway).hostname);
  const script = `function FindProxyForURL(url, host) { return host === ${host} ? "PROXY 127.0.0.1:${port}" : "DIRECT"; }`;
  return {
    mode: "pac_script",
    pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script).toString("base64")}`,
  };
}

// `directory` holds the helper program; `onState` is called with every new state:
// { state, authUrl, proxyPort, error }, where state is a Tailscale state or "Error".
function createTailnet({ directory, stateDir, onState }) {
  const program = path.join(
    directory,
    process.platform === "win32"
      ? "gome-remote-tsnet.exe"
      : "gome-remote-tsnet",
  );
  let child;
  let target = ""; // the gateway as host:port
  let state = { state: "Starting", authUrl: "", proxyPort: 0, error: "" };
  const relays = new Map(); // id -> { resolve, reject }
  let lastRelay = 0;

  const send = (message) => child?.stdin.write(`${JSON.stringify(message)}\n`);
  const update = (next) => {
    state = next;
    onState(next);
  };
  const failed = (error) =>
    update({ state: "Error", authUrl: "", proxyPort: 0, error });

  function receive(line) {
    const message = JSON.parse(line);
    if (!message.id) return update(message);
    const relay = relays.get(message.id);
    relays.delete(message.id);
    if (message.error) relay.reject(new Error(message.error));
    else relay.resolve(message.port);
  }

  function launch() {
    try {
      child = spawn(program, [], {
        // An inherited stream would give the helper a console window on Windows.
        stdio: [
          "pipe",
          "pipe",
          process.platform === "win32" ? "ignore" : "inherit",
        ],
        windowsHide: true,
      });
    } catch (error) {
      failed(error.message);
      setTimeout(launch, RESTART_DELAY_MS);
      return;
    }
    child.on("error", (error) => failed(error.message));
    child.on("close", (code) => {
      // An error the helper (or the failed start) reported says more than the exit code.
      if (state.state !== "Error") failed(`gome-remote-tsnet: ${code}`);
      for (const relay of relays.values())
        relay.reject(new Error("The Tailscale node stopped."));
      relays.clear();
      setTimeout(launch, RESTART_DELAY_MS);
    });
    child.stdin.on("error", () => {}); // a helper that is gone; "close" deals with it
    readline.createInterface({ input: child.stdout }).on("line", receive);
    send({ stateDir, hostname: nodeName(os.hostname()), gateway: target });
  }

  return {
    state: () => state,
    // Starts the node, or points a running one at another gateway.
    open(gateway) {
      const url = new URL(gateway);
      const started = !!target;
      target = `${url.hostname}:${url.port || 443}`;
      if (started) send({ gateway: target });
      else launch();
    },
    // Signs the node out; its state then asks for a new login.
    logout: () => send({ logout: true }),
    // Opens the UDP relay to a tailnet address and resolves its loopback port. There is
    // one relay: a new one replaces the last.
    relay: (ip, port) =>
      new Promise((resolve, reject) => {
        if (state.state !== "Running")
          throw new Error("The Tailscale node is not running.");
        const id = ++lastRelay;
        relays.set(id, { resolve, reject });
        send({ id, ip, port });
      }),
  };
}

module.exports = { createTailnet, proxyFor };
