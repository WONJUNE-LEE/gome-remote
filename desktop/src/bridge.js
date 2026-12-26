// Injected into the main frame of the app's window before the page's own scripts. It gives
// window.desktop (bridge version 8) and, on the local address page only,
// window.desktopSetup. The app checks the caller of every call (bridge.rs), so these grant
// nothing to any other page.
//
// The bridge is a contract with pages served by the gateway. Version 2 adds "auto" as a
// viewerState resolution, 3 the protocol "agent", 4 the clipboard, 5 the updater,
// 6 mediaRelay. Version 7 adds the window (titleBar, windowControl, onMaximizedChange) and
// the native key capture (keyCaptureSupported, keyCapture, onCapturedKey), and drops
// keyLockSupported and keyLock. Version 8 adds pasting files: `files` in what readClipboard
// answers, sendFiles, cancelFiles and onFileProgress.
function bridge(platform) {
  const call = (method, args) =>
    window.__TAURI_INTERNALS__
      .invoke("desktop_call", { method, args })
      .catch((error) => {
        throw new Error(error);
      });
  const listeners = {};
  const on = (name) => (callback) => {
    const set = (listeners[name] ??= new Set());
    set.add(callback);
    return () => set.delete(callback);
  };
  // The app calls this to send an event to the page.
  Object.defineProperty(window, "__desktopEvent", {
    value: (name, value) =>
      listeners[name]?.forEach((callback) => callback(value)),
  });
  const onMaximized = on("maximized");

  const desktop = {
    bridgeVersion: 8,
    // "buttons": no OS title bar, the page draws the window buttons and the drag area.
    // "inset": the Mac's traffic lights sit over the left of the page's 40px top bar.
    titleBar: platform === "macos" ? "inset" : "buttons",
    windowControl: (action) => call("windowControl", action),
    onMaximizedChange: (callback) => {
      let live = true;
      const off = onMaximized(callback);
      call("maximized").then(
        (maximized) => live && callback(maximized),
        () => {},
      );
      return () => {
        live = false;
        off();
      };
    },
    fullscreen: (enabled) => call("fullscreen", enabled),
    fullscreenState: () => call("fullscreenState"),
    onFullscreenChange: on("fullscreen"),
    viewerState: (state) => call("viewerState", state),
    onViewerAction: on("viewer-action"),
    readClipboard: () => call("readClipboard"),
    writeClipboard: (text, opts) => call("writeClipboard", { text, opts }),
    sendFiles: (target, files, again) =>
      call("sendFiles", { target, files, again }),
    cancelFiles: () => call("cancelFiles"),
    onFileProgress: on("file-progress"),
    keyCaptureSupported: platform === "windows",
    keyCapture: (enabled) => call("keyCapture", enabled),
    onCapturedKey: on("key"),
    mediaRelay: (address, port) => call("mediaRelay", { address, port }),
    openSetup: () => call("openSetup"),
    updateState: () => call("updateState"),
    checkUpdate: () => call("checkUpdate"),
    restartUpdate: () => call("restartUpdate"),
    onUpdateReady: on("update-ready"),
  };
  Object.defineProperty(window, "desktop", {
    value: Object.freeze(desktop),
    enumerable: true,
  });

  if (location.protocol === "tauri:" || location.hostname === "tauri.localhost")
    Object.defineProperty(window, "desktopSetup", {
      value: Object.freeze({
        current: () => call("setup.current"),
        save: (address) => call("setup.save", address),
        retry: () => call("setup.retry"),
        node: () => call("setup.node"),
        login: () => call("setup.login"),
        logout: () => call("setup.logout"),
        onNode: (callback) => {
          on("node")(callback);
        },
      }),
    });

  // F11 is the window's full screen and never reaches the page or the remote computer.
  const f11 = (event) => {
    if (event.key !== "F11") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "keydown" && !event.repeat)
      call("toggleFullscreen").catch(() => {});
  };
  addEventListener("keydown", f11, true);
  addEventListener("keyup", f11, true);
  // No browser menu; the page still gets the event for its own.
  addEventListener("contextmenu", (event) => event.preventDefault(), true);
}
