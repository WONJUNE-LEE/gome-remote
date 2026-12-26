// The viewer: one remote session at a time, its bar, the card shown while there is no
// picture, and the switcher that goes straight to another device.
import { createAgentSession, type AgentSession } from "./agent";
import { endText, startFailureReason } from "./agent-messages";
import { ApiError, api } from "./api";
import { localClipboardFor } from "./clipboard-local";
import {
  NOTICE_TEXT,
  createClipboardSync,
  type ClipboardSync,
} from "./clipboard-sync";
import { createFilePaste } from "./file-paste";
import { connectFailure, createSessionFlow } from "./flow";
import { createGuacamoleSession, type GuacamoleSession } from "./guacamole";
import { deviceNote, deviceScreen, type Home } from "./home";
import { createKeys } from "./keys";
import { guacamoleSource, videoSource } from "./measure";
import {
  dialog,
  el,
  hideNotice,
  hideToast,
  showFileProgress,
  showNotice,
  showScreen,
  showToast,
} from "./page";
import type { RemoteSession } from "./remote-session";
import { createResolution, sizeFor } from "./resolution";
import { lastScreen, saveScreen } from "./screens";
import { connectingText, openable, tileEnabled } from "./tiles";

// The picture kept for the list is taken soon after the start, then now and then, and at
// the end: an app that is closed or cut off has no last moment to do it. Taking it holds the
// page up for a frame or two, so it waits until the keyboard and mouse have been still.
const FIRST_SCREEN_MS = 3000;
const SCREEN_EVERY_MS = 60_000;
const STILL_MS = 1000;

// A Mac agent session that was lost (sleep, another network) comes back by itself, while the
// person is there: they touched the window this recently, or do now. Unattended it waits, so
// that a laptop waking up in a bag does not take the Mac from the computer in use.
const PRESENT_MS = 30_000;
const RESUME_EVERY_MS = 3000;
const RESUME_TRIES = 10;
const RESUMABLE = ["disconnected", "unavailable", "timeout"];

// iPadOS reports "MacIntel" too, and its keyboards have Command keys, so it counts.
const clientIsMac = () => /Mac/.test(navigator.platform);
const resolutionPicker = () => el<HTMLSelectElement>("resolution");

export function createViewer(home: Home) {
  let selected: Target | undefined;
  // Raised whenever a session is started or left; callbacks of an older one do nothing.
  let generation = 0;
  let session: RemoteSession | undefined;
  let agent: AgentSession | undefined;
  let guacamole: GuacamoleSession | undefined;
  // The clipboard sync of the open session (a new one for every session), and whether the
  // remote view counted as focused when it was last evaluated.
  let sync: ClipboardSync | undefined;
  let syncFocused = false;
  let resizeObserver: ResizeObserver | undefined;
  let screenTimer: ReturnType<typeof setTimeout> | undefined;
  // The remote has had time to draw; before that its picture may still be empty.
  let drawn = false;
  let fullscreen = false;
  // When the person last touched the window.
  let touchedAt = 0;
  // Tries left to bring the open Mac session back; 0 for a session that must not come back.
  let tries = 0;
  // It is lost and waits for its next try, or for the person.
  let lost = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;

  // When a connection may start, and what the session knows about its last attempt.
  const flow = createSessionFlow({
    begin: (input) => void connect(input),
    ended: (reason) => sessionEnded(reason),
  });
  // What size the remote gets: the picker's choice, or the window's size for "auto".
  const resolution = createResolution({
    send: (size) => session?.sendSize(size.width, size.height),
    viewport: () => ({
      width: el("viewport").clientWidth,
      height: el("viewport").clientHeight,
      ratio: window.devicePixelRatio,
    }),
  });
  const keys = createKeys({
    surface: () => (flow.active ? session?.element : undefined),
    toggleFullscreen: () => void setFullscreen(!fullscreen),
  });

  const filePaste = createFilePaste({
    send: api.sendFiles,
    cancel: api.cancelFiles,
    progress: showFileProgress,
    notify: showNotice,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
  });

  // ---- the bar, the app's menu and full screen ----
  function showState(state: "connecting" | "connected" | "ended") {
    el("bar-session").dataset.state = state;
    el("session-state").textContent = {
      connecting: "연결 중",
      connected: "연결됨",
      ended: "연결 끊김",
    }[state];
    el<HTMLButtonElement>("text-input").disabled = state !== "connected";
    el<HTMLButtonElement>("paste-remote").disabled =
      state !== "connected" || !sync;
  }
  function tellApp() {
    void api
      .viewerState({
        open: !el("session").hidden,
        connected: flow.active,
        protocol: selected?.protocol || null,
        resolution: resolutionPicker().value,
      })
      .catch(() =>
        showError("창 상태를 갱신하지 못했습니다. 앱을 다시 열어주세요."),
      );
  }
  function showError(message: string) {
    session?.release();
    el("viewer-error-text").textContent = message;
    if (!dialog("viewer-error").open) dialog("viewer-error").showModal();
  }
  function fullscreenChanged(enabled: boolean) {
    session?.release();
    fullscreen = enabled;
    // In the app's native full screen only the remote picture shows: the bar hides (F11 leaves).
    document.body.classList.toggle("fullscreen", enabled);
    el("fullscreen").title = enabled
      ? "전체 화면 나가기 (F11)"
      : "전체 화면 (F11)";
  }
  async function setFullscreen(enabled: boolean) {
    session?.release();
    dialog("viewer-error").close();
    try {
      await api.fullscreen(enabled);
    } catch {
      showError("전체화면을 변경하지 못했습니다. 다시 시도해주세요.");
    }
  }

  // ---- the card, over the device's last picture ----
  function showOverlay(
    kind: "connecting" | "ended",
    text?: { title: string; detail: string },
  ) {
    const ended = kind === "ended";
    const image = selected && lastScreen(selected.id)?.image;
    el("backdrop").hidden = !image;
    if (image) el<HTMLImageElement>("backdrop").src = image;
    el("overlay").hidden = false;
    el("overlay-spinner").hidden = ended;
    el("overlay-title").textContent = ended
      ? (text?.title ?? "연결이 끊겼습니다")
      : connectingText(selected?.name || "원격 데스크톱");
    el("overlay-detail").textContent =
      text?.detail ?? "작업은 그대로 남아 있습니다";
    el("overlay-detail").hidden = !ended;
    el("overlay-note").hidden =
      ended || selected?.profile !== "gnome-remote-login";
    el("overlay-cancel-row").hidden = ended;
    el("overlay-actions").hidden = !ended;
  }

  // ---- the picture for the list ----
  function keepScreen() {
    if (!flow.active || !selected) return;
    const picture = () => (agent ? agent.video : guacamole?.picture());
    saveScreen(selected.id, drawn ? picture() : undefined);
  }
  function keepScreenIn(ms: number) {
    screenTimer = setTimeout(() => {
      drawn = true;
      if (Date.now() - touchedAt < STILL_MS) return keepScreenIn(STILL_MS);
      keepScreen();
      keepScreenIn(SCREEN_EVERY_MS);
    }, ms);
  }
  function stopKeeping() {
    if (screenTimer !== undefined) clearTimeout(screenTimer);
    screenTimer = undefined;
    drawn = false;
  }

  // ---- the session ----
  // The remote view is focused while this window has the focus and the session shows a picture.
  function updateFocus(opts?: { read?: boolean }) {
    syncFocused = !!sync && document.hasFocus() && flow.active;
    sync?.setViewFocused(syncFocused, opts);
    keys.update(flow.active);
  }
  function endSync() {
    filePaste.cancel();
    sync?.end();
    sync = undefined;
    syncFocused = false;
  }
  function stop() {
    keepScreen();
    stopKeeping();
    generation++;
    closeSwitcher();
    session?.release();
    // Guacamole: keys and mouse held behind a paste go out (in order, before the connection
    // closes) so the remote is not left with a key down. The Mac channel drops them instead.
    if (guacamole) sync?.flush();
    flow.stopped();
    keys.update(false);
    resolution.stopped();
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    session?.close();
    session = agent = guacamole = undefined;
    // After the session is closed: keys still held for a paste are dropped with the channel.
    endSync();
    hideNotice();
    el("display").classList.remove("agent-display");
    el("display").replaceChildren();
    showState("ended");
  }
  // ---- a lost Mac session comes back ----
  const present = () => Date.now() - touchedAt < PRESENT_MS;
  function stopResume() {
    if (resumeTimer !== undefined) clearTimeout(resumeTimer);
    resumeTimer = undefined;
    lost = false;
  }
  function resumeIn(ms: number) {
    showState("connecting");
    showOverlay("connecting");
    resumeTimer = setTimeout(() => {
      tries--;
      flow.reconnect();
    }, ms);
  }
  function touched() {
    touchedAt = Date.now();
    if (lost && resumeTimer === undefined) resumeIn(0);
  }
  // WebKit reports a move when only the page under a still pointer changed.
  let pointerAt = "";
  window.addEventListener(
    "pointermove",
    ({ screenX, screenY }) => {
      const at = `${screenX},${screenY}`;
      if (at !== pointerAt) touched();
      pointerAt = at;
    },
    true,
  );
  for (const type of ["pointerdown", "keydown"])
    window.addEventListener(type, touched, true);
  window.addEventListener("focus", touched);
  window.addEventListener("keydown", filePaste.keydown, true);
  window.addEventListener("keyup", filePaste.keyup, true);
  window.addEventListener("pointerdown", filePaste.pointerdown, true);
  window.addEventListener("blur", filePaste.blur);
  api.onFileProgress(({ sent, total }) => filePaste.progress(sent, total));

  function sessionEnded(reason?: string) {
    session?.release();
    stopKeeping();
    endSync();
    keys.update(false);
    resolution.stopped();
    lost = tries > 0 && RESUMABLE.includes(reason ?? "");
    if (lost && present())
      // The first try goes out at once.
      resumeIn(tries === RESUME_TRIES ? 0 : RESUME_EVERY_MS);
    else {
      showState("ended");
      showOverlay("ended", endText(reason));
    }
    // The remote view keeps every key for itself: Tab goes on from the card. Not to a button,
    // which the Enter that was meant for the remote would press.
    el("overlay").focus();
    tellApp();
  }
  async function connect(input: ConnectInput) {
    const target = selected!;
    stopResume();
    stop();
    hideToast();
    // A list refresh still on its way must not take the screen from the session.
    home.leave();
    const current = generation;
    // Runs a callback of this session only while it is the open one.
    const mine =
      <A extends unknown[]>(run: (...args: A) => void) =>
      (...args: A) => {
        if (current === generation) run(...args);
      };
    document.body.classList.add("viewing");
    dialog("viewer-error").close();
    el("session-title").textContent = target.name;
    showScreen("session");
    tellApp();
    showState("connecting");
    showOverlay("connecting");
    // Both RDP and the Mac agent can follow the window size; macOS VNC cannot.
    const resizable = target.protocol !== "vnc";
    el("resolution-field").hidden = !resizable;
    // The screen is visible now, so "auto" can be measured: the window, in device pixels.
    const size = resolution.choose(resolutionPicker().value);
    flow.resize(size.width, size.height);
    resolution.begin(size, resizable);

    const toMac = target.platform === "mac";
    const swapKeys = toMac && !clientIsMac();
    let thisSync: ClipboardSync | undefined;
    // Everything sent to the remote waits behind a paste in progress (the paste barrier).
    const gate = (run: () => void, paste?: boolean) =>
      thisSync ? thisSync.gate(run, paste) : run();
    const onPasteKey = (event: KeyboardEvent) => thisSync?.pasteShortcut(event);
    const onConnected = mine(() => {
      flow.connected();
      tries = agent ? RESUME_TRIES : 0;
      resolution.connected();
      agent?.element.classList.add("agent-connected");
      tellApp();
      showState("connected");
      el("overlay").hidden = true;
      el("backdrop").hidden = true;
      opened.focus();
      // Session start pushes nothing: the clipboard is not read.
      updateFocus({ read: false });
      keepScreenIn(FIRST_SCREEN_MS);
    });
    // Only where there is a local clipboard to sync (the app with bridge 4 or later, or a
    // browser with navigator.clipboard).
    const local = localClipboardFor();
    if (target.protocol === "agent")
      session = agent = createAgentSession({
        swapKeys,
        signal: (sdp) =>
          api.agentSession({ targetId: input.targetId, ...size, sdp }),
        relay: api.mediaRelay,
        onFirstFrame: onConnected,
        onEnded: mine((reason) => flow.ended(reason)),
        gate,
        onPasteKey,
        // A watch switched on before the channel was open went nowhere: say it again.
        onChannelOpen: mine(() => {
          if (syncFocused) agent?.sendWatch(true);
        }),
        onAgentMessage: mine((m) => {
          if (m.type === "lock") thisSync?.setRemoteLocked(m.locked);
          else if (m.type === "clipboard")
            thisSync?.remoteClipboard(m.text, m.concealed);
          else if (m.type === "clipboard-other") thisSync?.remoteCopied();
          else thisSync?.remoteSkipped(m.reason);
        }),
      });
    else
      session = guacamole = createGuacamoleSession({
        connect: () => api.connect({ ...input, ...size }),
        viewport: el("viewport"),
        toMac,
        clientIsMac: clientIsMac(),
        active: () => flow.active,
        onConnected,
        onEnded: mine(() => flow.ended()),
        gate,
        onPasteKey,
        onClipboard:
          local &&
          mine((text) =>
            text === undefined
              ? thisSync?.remoteSkipped("too-large")
              : thisSync?.remoteClipboard(text, false),
          ),
        // It is the baseline: the remote announcing it back (it may be a password) is not
        // written to the local clipboard, and a different local clipboard is still sent at
        // the next paste.
        onTextSent: (text) => thisSync?.markSynced(text),
      });
    const opened = session;
    if (local)
      thisSync = sync = createClipboardSync({
        local,
        remote: opened,
        target: toMac ? (swapKeys ? "mac-swapped" : "mac") : "other",
        notify: mine((key) => showNotice(NOTICE_TEXT[key])),
        sendFiles: target.files
          ? mine((files, again) => {
              void filePaste.start(files, again, {
                target: target.id,
                done: (sent) => thisSync?.filesDone(sent),
                paste: () => opened.pasteShortcut(),
              });
            })
          : undefined,
        setTimeout: ((callback: () => void, ms?: number) =>
          setTimeout(callback, ms)) as typeof setTimeout,
        clearTimeout: ((id?: ReturnType<typeof setTimeout>) =>
          clearTimeout(id)) as typeof clearTimeout,
      });
    el("display").classList.toggle("agent-display", !!agent);
    el("display").append(opened.element);
    resizeObserver = new ResizeObserver(() => {
      guacamole?.fit();
      resolution.viewportChanged();
    });
    resizeObserver.observe(el("viewport"));
    try {
      await opened.start();
    } catch (error) {
      if (current !== generation) return;
      const kind = error instanceof ApiError ? error.kind : undefined;
      if (connectFailure(kind) === "forbidden") {
        leave();
        home.showFailure(kind);
      } else flow.ended(agent ? startFailureReason(error) : undefined);
    }
  }
  function open(target: Target) {
    if (!home.targets.includes(target) || !tileEnabled(target)) return;
    // The session screen may still be hidden, so "auto" is measured when the session starts.
    const size = sizeFor(resolutionPicker().value, {
      width: 0,
      height: 0,
      ratio: 1,
    });
    start(target, { targetId: target.id, ...size });
  }
  // The open session is stopped first, while `selected` still names its device.
  function start(target: Target, input: ConnectInput) {
    if (flow.active) stop();
    selected = target;
    tries = 0;
    flow.open(input);
  }
  function leave() {
    stopResume();
    tries = 0;
    stop();
    document.body.classList.remove("viewing");
    dialog("viewer-error").close();
    void setFullscreen(false);
    flow.discard();
    home.show();
    tellApp();
  }
  function back() {
    leave();
    void home.load();
  }
  // 연결 끊기: the session stops and the list comes back, with a toast that can open the
  // same target again with the same input. The toast's button is an explicit user action.
  function disconnect() {
    const target = selected;
    const input = flow.lastInput;
    back();
    if (!target || !input) return;
    showToast(`${target.name} 연결을 끊었습니다`, () => {
      // The list may have been refreshed since: open the target as it is listed now.
      const listed = home.targets.find((t) => t.id === target.id);
      if (listed && tileEnabled(listed)) start(listed, input);
    });
  }

  // ---- the switcher ----
  function closeSwitcher() {
    el("switcher").hidden = el("switcher-cover").hidden = true;
    el("switch-button").setAttribute("aria-expanded", "false");
  }
  function renderSwitcher() {
    el("switcher").replaceChildren(
      ...home.devices.map((device) => {
        const { target, vnc } = device;
        const here = selected?.id === target.id || selected?.id === vnc?.id;
        const to = openable(device);
        const item = document.createElement("button");
        item.className = `switch-item is-${here ? "online here" : to ? "online" : "offline"}`;
        item.disabled = !here && !to;
        const name = document.createElement("span");
        name.className = "switch-name";
        name.textContent = target.name;
        const note = document.createElement("span");
        note.className = "help";
        note.textContent = here ? "지금 보는 화면" : deviceNote(device);
        item.append(deviceScreen(device), name, note);
        item.onclick = () => {
          closeSwitcher();
          if (here) session?.focus();
          else if (to) open(to);
        };
        return item;
      }),
    );
  }
  function toggleSwitcher() {
    if (!el("switcher").hidden) return closeSwitcher();
    session?.release();
    keepScreen();
    renderSwitcher();
    el("switcher").hidden = el("switcher-cover").hidden = false;
    el("switch-button").setAttribute("aria-expanded", "true");
    // The states are from before the session: a device may have been turned on since.
    const listed = home.devices;
    void home.load().then(() => {
      if (home.devices !== listed && !el("switcher").hidden) renderSwitcher();
    });
  }

  // ---- the tools ----
  // The paste barrier sends the changed local clipboard, then the paste keys go out behind
  // it. Called straight from the click or the menu action (nothing awaited before it) so the
  // window is still focused for the read.
  function pasteClipboard() {
    const open = session;
    if (flow.active && open) sync?.pasteFromMenu(() => open.pasteShortcut());
  }
  function openTextDialog() {
    if (!flow.active) return;
    session?.release();
    el("text-error").hidden = true;
    dialog("text-dialog").showModal();
    el("remote-text").focus();
  }

  el("switch-button").onclick = toggleSwitcher;
  el("switcher-cover").onclick = () => {
    closeSwitcher();
    session?.focus();
  };
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || el("switcher").hidden) return;
    closeSwitcher();
    session?.focus();
  });
  el("overlay-back").onclick = el("overlay-cancel").onclick = back;
  el("overlay-reconnect").onclick = () => flow.reconnect();
  el("disconnect").onclick = disconnect;
  el("fullscreen").onclick = () => void setFullscreen(!fullscreen);
  resolutionPicker().onchange = () => {
    session?.release();
    tellApp();
    const size = resolution.choose(resolutionPicker().value);
    flow.resize(size.width, size.height);
  };
  el("text-input").onclick = openTextDialog;
  el("file-cancel").onclick = () => {
    filePaste.cancel();
    session?.focus();
  };
  el("paste-remote").onclick = () => {
    pasteClipboard();
    // Typing goes to the remote screen again, and Space/Enter do not press the button twice.
    session?.focus();
  };
  el<HTMLFormElement>("text-form").onsubmit = (event) => {
    event.preventDefault();
    const input = el<HTMLTextAreaElement>("remote-text");
    // The session can end behind the open dialog: what was typed stays.
    const done =
      !input.value || (flow.active && !!session?.sendText(input.value));
    el("text-error").hidden = done;
    if (!done) return;
    input.value = "";
    dialog("text-dialog").close();
  };
  api.onViewerAction((action) => {
    if (el("session").hidden) return;
    session?.release();
    if (action.startsWith("resolution:")) {
      if (!flow.active || selected?.protocol === "vnc") return;
      const picker = resolutionPicker();
      const size = action.slice("resolution:".length);
      if (!Array.from(picker.options).some((option) => option.value === size))
        return;
      picker.value = size;
      picker.dispatchEvent(new Event("change"));
    } else if (action === "disconnect") disconnect();
    else if (action === "reconnect") flow.reconnect();
    else if (action === "text-input") openTextDialog();
    else if (action === "paste-clipboard") pasteClipboard();
  });
  api.onFullscreenChange(fullscreenChanged);
  void api.fullscreenState().then(fullscreenChanged);
  window.addEventListener("blur", () => {
    session?.release();
    updateFocus();
  });
  window.addEventListener("focus", () => updateFocus());
  window.addEventListener("beforeunload", stop);

  return {
    open,
    // For the measurement mode (src/measure.ts).
    measure: {
      source: () =>
        agent
          ? videoSource(agent.video, (fx, fy) => agent?.clickAt(fx, fy))
          : guacamole?.client
            ? guacamoleSource(guacamole.client, el("display"))
            : undefined,
      soak: (ms: number) => agent?.watchFrames(ms),
    },
  };
}
