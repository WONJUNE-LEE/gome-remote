// The keys that belong to this computer rather than the remote one: F11, and who gets the
// Windows key. Everything else goes to the session's own listeners.
import { api, appMode } from "./api";
import { createKeyCapture } from "./key-capture";
import { KEY_LOCK_NOTICE, createKeyLock } from "./keyboard-lock";
import { el, showNotice } from "./page";

export interface KeysDeps {
  // The element that sends keys to the remote computer, while a session is connected.
  surface(): HTMLElement | undefined;
  toggleFullscreen(): void;
}

export function createKeys(deps: KeysDeps) {
  const timers = {
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as number),
  };
  // Apps before bridge version 7 (Electron): Chromium's keyboard lock.
  const lock = api.keyLockSupported
    ? createKeyLock({
        supported: true,
        enterHtml: () => api.keyLock(true),
        exitHtml: () => api.keyLock(false),
        lock: () =>
          navigator.keyboard ? navigator.keyboard.lock() : Promise.reject(),
        unlock: () => navigator.keyboard?.unlock(),
        isHtmlFullscreen: () => !!document.fullscreenElement,
        notify: (key) => showNotice(KEY_LOCK_NOTICE[key]),
        log: (reason) => console.warn(`key lock: ${reason}`),
        ...timers,
      })
    : undefined;
  const capture = api.keyCaptureSupported
    ? createKeyCapture({
        capture: api.keyCapture,
        notify: showNotice,
        ...timers,
      })
    : undefined;

  // A click on the remote view takes the keys again after Escape was held.
  el("display").addEventListener(
    "mousedown",
    () => (lock ?? capture)?.click(),
    true,
  );
  if (lock)
    document.addEventListener("fullscreenchange", () =>
      lock.fullscreenChanged(),
    );
  if (capture) {
    for (const type of ["keydown", "keyup"] as const)
      el("display").addEventListener(type, (event) => capture.key(event), true);
    api.onCapturedKey(({ type, ...init }) =>
      deps
        .surface()
        ?.dispatchEvent(
          new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true }),
        ),
    );
  }
  // F11 is local. The app reserves it itself, except while the old key lock is held.
  if (!appMode || lock) {
    const local = (event: KeyboardEvent) => {
      if (event.key !== "F11" || (appMode && !lock?.held)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "keydown" && !event.repeat) deps.toggleFullscreen();
    };
    window.addEventListener("keydown", local, true);
    window.addEventListener("keyup", local, true);
  }

  return {
    // The keys are wanted while a session is connected and this window has the focus.
    update(session: boolean) {
      const want = { session, focused: document.hasFocus() };
      lock?.update(want);
      capture?.update(want);
    },
    end() {
      lock?.end();
      capture?.update({ session: false, focused: document.hasFocus() });
    },
  };
}
