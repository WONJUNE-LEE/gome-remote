// The first screen: every device as its last picture. A click on the picture connects.
import { ApiError, api, appMode } from "./api";
import { errorScreen } from "./flow";
import { moreIcon, platformIcon } from "./icons";
import { el, showScreen } from "./page";
import { keepScreens, lastScreen } from "./screens";
import {
  featuredFirst,
  groupDevices,
  lastUsedText,
  metaText,
  openable,
  stateText,
  summaryText,
  tileState,
  type Device,
} from "./tiles";

// The list as it was last read, so the devices are on screen while their states are asked for.
const LIST = "gome-remote:targets";
function storedTargets(): Target[] {
  try {
    const list = JSON.parse(localStorage.getItem(LIST)!);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function storeTargets(targets: Target[] | undefined) {
  try {
    if (targets) localStorage.setItem(LIST, JSON.stringify(targets));
    else localStorage.removeItem(LIST);
  } catch {
    // Storage full or refused: the next start waits for the answer.
  }
}
// A computer that has just woken up has no network for a moment. The list is asked for again
// after this long, and stays on screen for this many failures.
export const RETRY_MS = 3000;
export const PATIENCE = 2;

export interface HomeDeps {
  open(target: Target): void;
  manage(device: Device): void;
}

const usedAt = ({ target, vnc }: Device) =>
  Math.max(
    lastScreen(target.id)?.at ?? 0,
    (vnc && lastScreen(vnc.id)?.at) ?? 0,
  );

// The picture of a device, or its icon while there is none.
export function deviceScreen({ target }: Device): HTMLElement {
  const image = lastScreen(target.id)?.image;
  if (image) {
    const picture = document.createElement("img");
    picture.className = "screen-image";
    picture.src = image;
    picture.alt = "";
    return picture;
  }
  const empty = document.createElement("span");
  empty.className = "screen-empty";
  empty.innerHTML = platformIcon[target.platform];
  return empty;
}
// What stands beside the name: a state worth knowing, else when it was last used.
export function deviceNote(device: Device): string {
  const state = tileState(device.target);
  if (state !== "online") return stateText(device.target, state);
  const at = usedAt(device);
  return at ? lastUsedText(at, Date.now()) : metaText(device.target);
}

export function createHome(deps: HomeDeps) {
  let targets: Target[] = storedTargets();
  let devices: Device[] = [];
  let generation = 0;
  let shown = "";
  // The gateway has answered since the page opened: the states on screen are its own.
  let answered = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let menuDevice: Device | undefined;
  let deviceMenu: HTMLElement | undefined;

  const text = (className: string, value: string) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = value;
    return span;
  };
  const button = (className: string, label: string, run: () => void) => {
    const node = document.createElement("button");
    node.className = className;
    node.textContent = label;
    node.onclick = run;
    return node;
  };

  // The one visible button of a device: connect on the large one, and the way out of a
  // state in which a click on the picture cannot help.
  function mainAction(device: Device, featured: boolean) {
    const { target, vnc } = device;
    if (tileState(target) === "setup")
      return button("device-action", "설정하기", () => deps.manage(device));
    const opens = openable(device);
    if (opens && opens === vnc)
      return button("device-action", "화면 공유로 열기", () => deps.open(vnc));
    if (featured && opens)
      return button(
        "device-action primary",
        lastScreen(target.id) ? "이어서 연결" : "연결",
        () => deps.open(target),
      );
    return undefined;
  }

  function card(device: Device, featured: boolean) {
    const { target } = device;
    const node = document.createElement("article");
    node.className = `device is-${tileState(target)}${featured ? " featured" : ""}`;
    const open = document.createElement("button");
    open.className = "device-connect";
    open.setAttribute("aria-label", `${target.name} 연결`);
    open.disabled = openable(device) !== target;
    open.onclick = () => deps.open(target);
    open.append(deviceScreen(device));
    const more = document.createElement("button");
    more.className = "icon-button device-manage";
    more.innerHTML = moreIcon;
    more.setAttribute("aria-label", `${target.name} 메뉴`);
    const wrap = document.createElement("div");
    wrap.className = "menu-wrap";
    wrap.append(more);
    more.onclick = (event) => {
      event.stopPropagation();
      const reopen = menuDevice !== device;
      closeMenus();
      if (reopen) openDeviceMenu(device, wrap);
    };
    const line = document.createElement("div");
    line.className = "device-line";
    const action = mainAction(device, featured);
    line.append(
      text("dot", ""),
      text("device-name", target.name),
      text("device-note", deviceNote(device)),
      ...(action ? [action] : []),
      wrap,
    );
    node.append(open, line);
    return node;
  }

  function openDeviceMenu(device: Device, wrap: HTMLElement) {
    menuDevice = device;
    const menu = (deviceMenu = document.createElement("div"));
    menu.className = "menu device-menu";
    menu.setAttribute("role", "menu");
    const { vnc } = device;
    if (vnc) {
      const item = button("", "화면 공유(VNC)로 열기", () => deps.open(vnc));
      item.disabled = openable({ target: vnc }) !== vnc;
      menu.append(item);
    }
    menu.append(button("", "기기 설정", () => deps.manage(device)));
    wrap.append(menu);
  }
  function closeMenus() {
    menuDevice = undefined;
    deviceMenu?.remove();
    el("menu").hidden = true;
    el("menu-button").setAttribute("aria-expanded", "false");
  }

  function render() {
    closeMenus();
    devices = groupDevices(targets);
    el("home-title").textContent = answered
      ? summaryText(devices)
      : "기기를 확인하는 중";
    const wall = el("devices");
    wall.dataset.count = String(Math.min(devices.length, 3));
    wall.replaceChildren(
      ...featuredFirst(devices, usedAt).map((d, i) => card(d, i === 0)),
    );
  }

  function stopRetry() {
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
  }
  // Reads the list again. With a list on screen it is replaced only when something in it
  // changed, so a click that is under way does not lose its button. A failure is tried again,
  // and never takes the screen from a session.
  async function load() {
    const current = ++generation;
    stopRetry();
    try {
      const result = await api.targets();
      if (current !== generation) return false;
      failures = 0;
      const next = JSON.stringify(
        result.targets.map(({ agent, ...t }) => [t, agent?.issue]),
      );
      // The buttons on screen hold the targets they were made from, so both change together.
      if (next !== shown) {
        answered = true;
        shown = next;
        targets = result.targets;
        storeTargets(targets);
        keepScreens(targets.map((t) => t.id));
        render();
      }
      return true;
    } catch (error) {
      if (current !== generation || !el("session").hidden) return false;
      const kind = error instanceof ApiError ? error.kind : undefined;
      // Another account has to be chosen first: asking again changes nothing.
      const refused = kind === "forbidden";
      if (!refused) retry = setTimeout(() => void reload(), RETRY_MS);
      if (!refused && targets.length && failures++ < PATIENCE) return false;
      if (refused) storeTargets(undefined);
      targets = [];
      shown = "";
      showFailure(kind);
      return false;
    }
  }
  // By itself, on the list and on the screen that stands in for it: that one stays until there
  // is a list again.
  async function reload() {
    if (document.hidden || (el("home").hidden && el("state").hidden)) return;
    if (await load()) showScreen("home");
  }
  async function refresh() {
    closeMenus();
    failures = PATIENCE; // asked for: a failure is told at once
    if (targets.length && !shown) {
      render();
      showScreen("home");
    } else if (!targets.length) {
      showScreen("state");
      el("state-spinner").hidden = false;
      el("state-title").hidden = true;
      el("state-actions").hidden = true;
    }
    if (await load()) showScreen("home");
  }
  // The screens for a failure are decided in flow.ts. "다시 시도" is shown on both: a
  // refused login can be fixed by switching the Tailscale account on this device.
  function showFailure(kind: string | undefined) {
    const screen = errorScreen(kind, appMode);
    showScreen("state");
    el("state-spinner").hidden = true;
    el("state-title").hidden = false;
    el("state-actions").hidden = false;
    el("state-title").textContent = screen.title;
    el("state-address").hidden = !screen.showAddressButton;
    el("state-address").textContent =
      screen.screen === "forbidden"
        ? "Tailscale 계정 바꾸기"
        : "서버 주소 바꾸기";
  }

  document.addEventListener("click", closeMenus);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenus();
  });
  el("menu-button").onclick = (event) => {
    event.stopPropagation();
    const open = el("menu").hidden;
    closeMenus();
    el("menu").hidden = !open;
    el("menu-button").setAttribute("aria-expanded", String(open));
  };
  el("menu-refresh").onclick = () => void refresh();
  el("state-retry").onclick = () => void refresh();
  // States go stale while the window is in the background.
  window.addEventListener("focus", () => void reload());

  return {
    refresh,
    load,
    showFailure,
    closeMenus,
    get targets() {
      return targets;
    },
    get devices() {
      return devices;
    },
    // Another screen takes over: a list request still on its way must not take it back.
    leave() {
      generation++;
      stopRetry();
      closeMenus();
    },
    // Back on the list: the last pictures have changed.
    show() {
      render();
      showScreen("home");
    },
  };
}
export type Home = ReturnType<typeof createHome>;
