// The Windows key in the desktop app: while a remote session is shown
// and the window has the focus, the app hands the system's keys (the Windows key and what is
// pressed with it, Alt+Tab, ...) to the page instead of to Windows. Holding Escape gives
// them back; a click on the remote picture takes them again.
export const KEY_NOTICE = {
  taken: "Windows 키가 원격 화면으로 갑니다. Esc를 길게 누르면 풀립니다",
  released: "Windows 키가 이 PC로 돌아왔습니다. 화면을 클릭하면 다시 갑니다",
} as const;
export const RELEASE_HOLD_MS = 1500;

export interface KeyCaptureDeps {
  capture(on: boolean): Promise<boolean>;
  notify(text: string): void;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export function createKeyCapture(deps: KeyCaptureDeps) {
  let session = false;
  let focused = false;
  let released = false; // Escape was held: off until a click or a new focus
  let on = false;
  let notified = false;
  let hold: unknown;

  const stopHold = () => {
    if (hold !== undefined) deps.clearTimeout(hold);
    hold = undefined;
  };
  function apply() {
    const want = session && focused && !released;
    if (want === on) return;
    on = want;
    stopHold();
    void deps
      .capture(want)
      .then((held) => {
        if (!want || !held || notified) return;
        notified = true;
        deps.notify(KEY_NOTICE.taken);
      })
      .catch(() => {});
  }
  return {
    update(want: { session: boolean; focused: boolean }) {
      if (focused !== want.focused) released = false;
      if (!want.session) notified = false;
      session = want.session;
      focused = want.focused;
      apply();
    },
    click() {
      released = false;
      apply();
    },
    key(event: { type: string; code: string }) {
      if (event.code !== "Escape") return;
      if (event.type === "keyup") return stopHold();
      if (!on || hold !== undefined) return;
      hold = deps.setTimeout(() => {
        released = true;
        apply();
        deps.notify(KEY_NOTICE.released);
      }, RELEASE_HOLD_MS);
    },
  };
}
