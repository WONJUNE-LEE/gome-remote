const {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  ipcMain,
  dialog,
  Menu,
  nativeTheme,
  shell,
} = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { AddressStore, gatewayOrigin } = require("./address.cjs");
const { createUpdater } = require("./updater.cjs");
const { createClipboardService } = require("./clipboard.cjs");
const { createTailnet, proxyFor } = require("./tailnet.cjs");
const smokeTest = process.argv.includes("--smoke-test");
let smokeTimer;

// One app per data directory: two would run two Tailscale nodes on the same state. A
// second start only brings the first window to the front.
if (!smokeTest && !app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});

// The app is a thin window: it shows the gateway's own web page. The only local page is
// setup.html, where the user types the server address.
const setupPage = pathToFileURL(path.join(__dirname, "setup.html")).href;
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};
const pageOf = (url) => String(url).split(/[?#]/)[0];
const ERR_ABORTED = -3;

let window;
let store;
let gateway = ""; // configured gateway origin, "" until the user enters one
let tailnet; // the app's own Tailscale node (tailnet.cjs)
let nodeRunning = false;
let onSetup = false; // the address page is what the window shows or is loading
// A development gateway on http://127.0.0.1 does not use the node.
const onTailnet = () => gateway.startsWith("https:");
let fullscreenTarget = false;
let fullscreenTransition = false;
// How long the page may take to answer a key lock script. A denied fullscreen permission
// makes requestFullscreen hang (measured on Electron 44), so a page that never answers
// counts as a refusal.
const KEY_LOCK_SCRIPT_MS = 2000;
const KEY_LOCK_ON =
  "document.documentElement.requestFullscreen().then(() => true)";
const KEY_LOCK_OFF =
  "document.fullscreenElement ? document.exitFullscreen().then(() => true) : true";
// Runs a key lock script in the page with a user gesture. Resolves true only when the
// page says so; rejection, any other answer or silence for KEY_LOCK_SCRIPT_MS is false.
function runKeyLockScript(script) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(false), KEY_LOCK_SCRIPT_MS);
    try {
      window.webContents.executeJavaScript(script, true).then(
        (result) => done(result === true),
        () => done(false),
      );
    } catch {
      done(false);
    }
  });
}
function applyFullscreenTarget() {
  if (fullscreenTransition || window.isFullScreen() === fullscreenTarget)
    return;
  fullscreenTransition = true;
  window.setFullScreen(fullscreenTarget);
}
function requestFullscreen(enabled) {
  fullscreenTarget = enabled;
  applyFullscreenTarget();
}

// Every IPC call must come from the top frame of this window, and from the page the
// channel is meant for: the gateway origin for bridge calls, the local setup page for
// address changes. Anything else (another origin, a subframe) is refused.
function handle(audience, channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      throw new Error("Untrusted sender.");
    const url = event.senderFrame.url;
    const allowed =
      audience === "gateway"
        ? !!gateway && originOf(url) === gateway
        : pageOf(url) === setupPage;
    if (!allowed) throw new Error("Untrusted origin.");
    return callback(...args);
  });
}

// "auto" follows the window size; it is the default and comes first.
const resolutions = ["auto", "1440x900", "1920x1080", "2560x1440"];
const resolutionLabel = (size) =>
  size === "auto" ? "자동 (창 크기)" : size.replace("x", " × ");
const closedViewer = {
  open: false,
  connected: false,
  protocol: null,
  resolution: resolutions[0],
};
let viewerState = closedViewer;
// Windows and Linux: the window has no title bar of its own. The page's top bar takes its
// place and the OS draws the caption buttons over it (the overlay), in the bar's colours:
// dark on a session in either theme, the page background on the list.
const mac = process.platform === "darwin";
const BAR_HEIGHT = 40;
function titleBarOverlay(state) {
  return state.open || nativeTheme.shouldUseDarkColors
    ? { color: "#202020", symbolColor: "#f2f2f2", height: BAR_HEIGHT }
    : { color: "#f3f3f3", symbolColor: "#1a1a1a", height: BAR_HEIGHT };
}
function applyTitleBarOverlay() {
  if (mac || !window || window.isDestroyed()) return;
  window.setTitleBarOverlay(titleBarOverlay(viewerState));
}
// Follows what the page shows: the caption button colours, and on a Mac the Remote menu
// entries that make sense for it.
function applyViewerState(state) {
  viewerState = state;
  applyTitleBarOverlay();
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  menu.getMenuItemById("disconnect").enabled = state.open;
  menu.getMenuItemById("reconnect").enabled = state.open && !state.connected;
  menu.getMenuItemById("text-input").enabled = state.open && state.connected;
  menu.getMenuItemById("paste-clipboard").enabled =
    state.open && state.connected;
  menu.getMenuItemById("resolution").enabled =
    state.open &&
    state.connected &&
    (state.protocol === "rdp" || state.protocol === "agent");
  for (const size of resolutions)
    menu.getMenuItemById(`resolution:${size}`).checked =
      size === state.resolution;
}

// The updater exists only in a packaged app (and never in the smoke test); readyVersion is
// set once an update has been downloaded and waits for a restart.
let updater;
let readyVersion = "";
// Only the Mac app has an application menu. On Windows and Linux every entry lives in the
// page (its top bar, its overlays and its settings menu), and no menu bar is shown.
function buildMenu() {
  const command = (id, label) => ({
    id,
    label,
    enabled: false,
    click: () => window.webContents.send("remote:viewer-action", id),
  });
  return Menu.buildFromTemplate([
    { role: "appMenu" },
    // On macOS the text fields' Command+C, V, X, A and Z exist only as Edit menu items:
    // without this menu nothing can be pasted into the server address or the device
    // forms. The remote view prevents the default of every key it sends, so these items
    // never take a key away from the remote computer.
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "전체 화면",
          accelerator: "F11",
          click: () =>
            requestFullscreen(
              fullscreenTransition ? !fullscreenTarget : !window.isFullScreen(),
            ),
        },
        { role: "resetZoom" },
      ],
    },
    {
      label: "원격",
      submenu: [
        {
          id: "resolution",
          label: "해상도",
          enabled: false,
          submenu: resolutions.map((size) => ({
            id: `resolution:${size}`,
            label: resolutionLabel(size),
            type: "radio",
            checked: size === resolutions[0],
            click: () =>
              window.webContents.send(
                "remote:viewer-action",
                `resolution:${size}`,
              ),
          })),
        },
        command("text-input", "텍스트 입력"),
        command("paste-clipboard", "클립보드 붙여넣기"),
        command("reconnect", "다시 연결"),
        command("disconnect", "연결 끊기"),
        { type: "separator" },
        {
          id: "change-server",
          label: "서버 주소 바꾸기",
          click: () => void showSetup(),
        },
        ...(updater
          ? [
              { type: "separator" },
              {
                id: "check-update",
                label: "업데이트 확인",
                click: () => updater.checkNow(),
              },
              {
                id: "restart-update",
                label: `다시 시작해서 업데이트 (v${readyVersion})`,
                visible: !!readyVersion,
                click: () => updater.restart(),
              },
            ]
          : []),
      ],
    },
    { role: "windowMenu" },
  ]);
}
// Replaces the whole application menu and carries the viewer state over. Changing
// `visible` or the label of an item that is already in the menu is not reliably shown on
// every platform (Windows and Linux draw the menu bar once), so a new menu is set instead.
function setMenu() {
  Menu.setApplicationMenu(mac ? buildMenu() : null);
  applyViewerState(viewerState);
}
function showSetup(reason) {
  onSetup = true;
  // The address page has no viewer: close the menu entries and leave fullscreen, or a
  // viewer opened a moment ago would keep them enabled for a page that ignores them.
  applyViewerState(closedViewer);
  requestFullscreen(false);
  // A page that holds the key lock gives it back before it goes (navigating away would
  // end it too, but nothing should depend on that).
  if (
    process.platform === "win32" &&
    originOf(window.webContents.mainFrame.url) === gateway
  )
    void runKeyLockScript(KEY_LOCK_OFF);
  return window
    .loadURL(reason ? `${setupPage}?reason=${reason}` : setupPage)
    .catch(() => {});
}
const useNodeProxy = () =>
  window.webContents.session.setProxy(
    proxyFor(gateway, tailnet.state().proxyPort),
  );
// Opens the gateway, or the address page until the node is running (it shows what the node
// waits for, and nodeChanged comes back here).
async function openGateway() {
  if (onTailnet()) {
    tailnet.open(gateway);
    if (!nodeRunning) return showSetup();
    await useNodeProxy();
  }
  onSetup = false;
  return window.loadURL(gateway).catch(() => {});
}
// What the address page may know about the node; the login URL stays here.
function nodeView() {
  if (!onTailnet()) return null;
  const { state, authUrl, error } = tailnet.state();
  return { state, canLogin: !!authUrl, error };
}
function nodeChanged({ state }) {
  const wasRunning = nodeRunning;
  nodeRunning = state === "Running";
  if (!onTailnet() || window.isDestroyed()) return;
  // The login expired behind an open page: nothing there works until it is renewed.
  if (!onSetup && (state === "NeedsLogin" || state === "NeedsMachineAuth"))
    void showSetup();
  if (onSetup) window.webContents.send("setup:node-state", nodeView());
  if (nodeRunning && !wasRunning) {
    if (onSetup) void openGateway();
    else void useNodeProxy(); // the helper was restarted behind an open page
  }
}
function openExternal(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:")
      Promise.resolve(shell.openExternal(parsed.href)).catch(() => {});
  } catch {
    // not a URL; ignore
  }
}

app
  .whenReady()
  .then(async () => {
    // The smoke test must end by itself, with 0 or 1, whatever the page does.
    if (smokeTest)
      smokeTimer = setTimeout(() => {
        console.error("Desktop smoke test timed out.");
        app.exit(1);
      }, 60_000);
    const userData = app.getPath("userData");
    // Versions before 0.2 kept the gateway token and desktop passwords here. The new
    // design never reads them, so remove the only remaining copy.
    // Only these two fixed names are touched; rm without `recursive` unlinks a symlink
    // and never follows it. A failure (a directory of that name, EPERM, a lock) is
    // logged and ignored so it cannot keep the app from starting.
    await Promise.all(
      ["vault.enc", "vault.enc.tmp"].map((name) =>
        fs.rm(path.join(userData, name), { force: true }).catch((error) => {
          console.error(
            `Could not remove old ${name}: ${error.code || "error"}`,
          );
        }),
      ),
    );
    store = new AddressStore(path.join(userData, "gateway.json"));
    gateway = await store.load();
    tailnet = createTailnet({
      directory: app.isPackaged
        ? process.resourcesPath
        : path.join(__dirname, "../tsnet/bin"),
      stateDir: path.join(userData, "tsnet"),
      onState: nodeChanged,
    });

    handle("setup", "setup:current", () => gateway);
    handle("setup", "setup:save", async (address) => {
      const saved = await store.save(gatewayOrigin(address));
      gateway = saved;
      void openGateway();
      return { gateway: saved };
    });
    handle("setup", "setup:retry", () => {
      if (!gateway) throw new Error("서버 주소를 먼저 입력해주세요.");
      void openGateway();
    });
    handle("setup", "setup:node", nodeView);
    handle("setup", "setup:login", async () => {
      const { authUrl } = tailnet.state();
      if (authUrl.startsWith("https://")) await shell.openExternal(authUrl);
    });
    handle("setup", "setup:logout", () => {
      tailnet.logout();
      // Kept-alive connections belong to the old account's node address.
      return window.webContents.session.closeAllConnections();
    });
    // The Mac agent's media: the page talks to a loopback port and the node carries it to
    // the Mac. Answers null when the gateway is not on the node.
    handle("gateway", "remote:media-relay", (address, port) => {
      if (
        typeof address !== "string" ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
      )
        throw new Error("Invalid relay target.");
      return onTailnet() ? tailnet.relay(address, port) : null;
    });
    handle("gateway", "remote:open-setup", () => {
      void showSetup();
    });
    handle("gateway", "remote:fullscreen", (enabled) => {
      if (typeof enabled !== "boolean")
        throw new Error("Invalid fullscreen state.");
      requestFullscreen(enabled);
    });
    handle("gateway", "remote:fullscreen-state", () => window.isFullScreen());
    // The Windows key lock: the page asks for HTML full screen (which, with
    // disableHtmlFullscreenWindowResize, keeps the window as it is) and takes
    // navigator.keyboard.lock() itself. Main only runs the full screen script with a user
    // gesture. Native full screen is never touched here. Other systems refuse.
    handle("gateway", "remote:key-lock", async (on) => {
      if (typeof on !== "boolean") throw new Error("Invalid key lock state.");
      if (process.platform !== "win32") return false;
      if (on && !window.isFocused()) return false;
      return runKeyLockScript(on ? KEY_LOCK_ON : KEY_LOCK_OFF);
    });
    // The page's settings menu: the updater's state, a manual check, and the restart once
    // an update has been downloaded. An app without an updater says so and does nothing.
    handle("gateway", "remote:update-state", () => ({
      supported: !!updater,
      ready: readyVersion,
    }));
    handle("gateway", "remote:check-update", async () => {
      if (updater) await updater.checkNow();
    });
    handle("gateway", "remote:restart-update", () => {
      if (updater) updater.restart();
    });
    handle("gateway", "remote:viewer-state", (state) => {
      if (
        !state ||
        typeof state.open !== "boolean" ||
        typeof state.connected !== "boolean" ||
        ![null, "rdp", "vnc", "agent"].includes(state.protocol) ||
        !resolutions.includes(state.resolution)
      )
        throw new Error("Invalid viewer state.");
      applyViewerState(state);
    });
    // Clipboard text only moves while this window has focus; the service answers with a
    // result instead of throwing when it does not.
    const clipboardService = createClipboardService({
      clipboard,
      ClipboardItem,
      Blob: require("node:buffer").Blob,
      platform: process.platform,
      isFocused: () => !!window && !window.isDestroyed() && window.isFocused(),
      log: (line) => console.error(line),
    });
    handle("gateway", "remote:clipboard-read", () => clipboardService.read());
    handle("gateway", "remote:clipboard-write", (text, opts) =>
      clipboardService.write(text, opts),
    );
    if (app.isPackaged && !smokeTest) {
      try {
        updater = createUpdater({
          autoUpdater: require("electron-updater").autoUpdater,
          dialog,
          getWindow: () =>
            window && !window.isDestroyed() ? window : undefined,
          appVersion: app.getVersion(),
          onReady: (version) => {
            readyVersion = version;
            setMenu();
            // The page's settings menu shows the restart entry from now on.
            if (
              window &&
              !window.isDestroyed() &&
              originOf(window.webContents.mainFrame.url) === gateway
            )
              window.webContents.send("remote:update-ready", version);
          },
          setTimeout,
          setInterval,
          log: (line) => console.error(line),
        });
      } catch (error) {
        // An update problem must never keep the app from starting.
        console.error(`Updater unavailable: ${error.message}`);
      }
    }
    setMenu();
    window = new BrowserWindow({
      show: !smokeTest,
      width: 1420,
      height: 940,
      minWidth: 900,
      minHeight: 620,
      title: "Gome Remote",
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#202020" : "#f3f3f3",
      // Windows and Linux: no OS title bar; the page's 40px bar is the title bar.
      ...(mac
        ? {}
        : {
            titleBarStyle: "hidden",
            titleBarOverlay: titleBarOverlay(viewerState),
          }),
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        // HTML full screen (the key lock's carrier) must not resize or full-screen the
        // window; F11 is the only way into native full screen.
        disableHtmlFullscreenWindowResize: true,
      },
    });
    const publishFullscreen = () => {
      const requested = fullscreenTransition;
      fullscreenTransition = false;
      if (!requested) fullscreenTarget = window.isFullScreen();
      window.webContents.send("remote:fullscreen-state", window.isFullScreen());
      // Serialize OS transitions so a pending entry cannot swallow an exit request.
      applyFullscreenTarget();
    };
    nativeTheme.on("updated", applyTitleBarOverlay);
    window.on("enter-full-screen", publishFullscreen);
    window.on("leave-full-screen", publishFullscreen);
    window.webContents.on("before-input-event", (event, input) => {
      if (input.key !== "F11") return;
      // Intercept both edges before Guacamole or a menu accelerator can receive F11.
      event.preventDefault();
      if (input.type === "keyDown" && !input.isAutoRepeat)
        requestFullscreen(
          fullscreenTransition ? !fullscreenTarget : !window.isFullScreen(),
        );
    });
    // The window may only ever show the gateway origin (and the local address page,
    // which the main process loads itself). Links elsewhere go to the OS browser when they are http(s) and are dropped otherwise.
    const stay = (event, url) => {
      if (originOf(url) === gateway) return;
      event.preventDefault();
      openExternal(url);
    };
    window.webContents.on("will-navigate", stay);
    window.webContents.on("will-redirect", stay);
    window.webContents.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: "deny" };
    });
    // A gateway that is down shows as a failed load, or as an error status from
    // Tailscale Serve. Either way the user lands on a page where the address can change.
    window.webContents.on(
      "did-fail-load",
      (_event, code, _description, url, isMainFrame) => {
        if (isMainFrame && code !== ERR_ABORTED && originOf(url) === gateway)
          void showSetup("unreachable");
      },
    );
    window.webContents.on("did-navigate", (_event, url, status) => {
      if (originOf(url) === gateway && status >= 400)
        void showSetup("unreachable");
    });
    // Full screen and the keyboard lock (HTML full screen is how the lock is taken) are
    // granted to the gateway page only; the check handler stays closed, so everything
    // else, automatic full screen included, is refused.
    window.webContents.session.setPermissionRequestHandler(
      (_webContents, permission, callback, details) =>
        callback(
          // Only the Windows app has the key lock; elsewhere nothing is granted, as in 0.3.2.
          process.platform === "win32" &&
            (permission === "fullscreen" || permission === "keyboardLock") &&
            !!gateway &&
            originOf(details?.requestingUrl) === gateway,
        ),
    );
    window.webContents.session.setPermissionCheckHandler(() => false);
    if (smokeTest || !gateway) await showSetup();
    else void openGateway();
    // Started last, so a failure in the updater cannot keep the window from opening.
    try {
      if (updater) updater.start();
    } catch (error) {
      console.error(`Updater not started: ${error.message}`);
    }
    if (smokeTest) {
      // Run with a throwaway --user-data-dir: with no saved address it only shows the
      // local address page, so there is no network and no real settings are touched.
      const state = await window.webContents.executeJavaScript(
        "({page: location.href.split(/[?#]/)[0], title: document.title, bridgeVersion: window.desktop.bridgeVersion, read: typeof window.desktop.readClipboard, keyLock: typeof window.desktop.keyLock, relay: typeof window.desktop.mediaRelay, setup: typeof window.desktopSetup.save})",
      );
      console.log(JSON.stringify(state));
      if (
        state.page !== setupPage ||
        state.title !== "Gome Remote" ||
        state.bridgeVersion !== 6 ||
        state.read !== "function" ||
        state.keyLock !== "function" ||
        state.relay !== "function" ||
        state.setup !== "function"
      )
        throw new Error("The address page or the bridge is not as expected.");
      clearTimeout(smokeTimer);
      app.quit();
    }
  })
  .catch((error) => {
    clearTimeout(smokeTimer);
    if (smokeTest) {
      console.error("Desktop smoke test failed:", error.message);
      app.exit(1);
      return;
    }
    dialog.showErrorBox("Gome Remote", error.message);
    app.quit();
  });

app.on("window-all-closed", () => app.quit());
