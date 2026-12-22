// The keys that belong to this computer rather than the remote one: F11, and who gets the
// Windows key. Everything else goes to the session's own listeners.
import { api, appMode } from "./api";
import { createKeyCapture } from "./key-capture";
import { el, showNotice } from "./page";

export interface KeysDeps {
  // The element that sends keys to the remote computer, while a session is connected.
  surface(): HTMLElement | undefined;
  toggleFullscreen(): void;
}

export function createKeys(deps: KeysDeps) {
  const capture = api.keyCaptureSupported
    ? createKeyCapture({
        capture: api.keyCapture,
        notify: showNotice,
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: (id) => clearTimeout(id as number),
      })
    : undefined;
  if (capture) {
    const display = el("display");
    // A click on the remote view takes the keys again after Escape was held.
    display.addEventListener("mousedown", () => capture.click(), true);
    for (const type of ["keydown", "keyup"] as const)
      display.addEventListener(type, (event) => capture.key(event), true);
    api.onCapturedKey(({ type, ...init }) =>
      deps
        .surface()
        ?.dispatchEvent(
          new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true }),
        ),
    );
  }
  // The app keeps F11 for itself; in a browser the page does.
  if (!appMode) {
    const local = (event: KeyboardEvent) => {
      if (event.key !== "F11") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "keydown" && !event.repeat) deps.toggleFullscreen();
    };
    window.addEventListener("keydown", local, true);
    window.addEventListener("keyup", local, true);
  }
  return {
    // The keys are wanted while a session is connected and this window has the focus.
    update: (session: boolean) =>
      capture?.update({ session, focused: document.hasFocus() }),
  };
}
