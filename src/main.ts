// The page: a list of devices, their management and one remote session. This file only puts
// the parts together and handles what belongs to the window itself.
import { api, appMode, autoResolution } from "./api";
import { createHome, type Home } from "./home";
import { restoreIcon, maximizeIcon } from "./icons";
import { createManage } from "./manage";
import { initMeasure } from "./measure";
import { el } from "./page";
import { createViewer } from "./session";

document.body.classList.toggle("app-mode", appMode);
// Apps with bridge version 1 reject "auto" in viewerState. Without it the select starts
// on 1440x900, as it did before "auto" existed.
if (!autoResolution) {
  const select = el<HTMLSelectElement>("resolution");
  select.remove(
    Array.from(select.options).findIndex((o) => o.value === "auto"),
  );
}

// ---- the window's title bar is this page's top bar ----
// "buttons" (Windows): the page draws the window buttons. "inset" (Mac): the system's own
// buttons sit over the left end of the bar.
if (api.titleBar) {
  document.body.classList.add(`title-${api.titleBar}`);
  el("topbar").addEventListener("mousedown", (event) => {
    if (
      event.button !== 0 ||
      (event.target as Element).closest("button, label")
    )
      return;
    // The second press of a double click; a drag would swallow the dblclick event.
    void api.windowControl(event.detail === 2 ? "toggle-maximize" : "drag");
  });
}
if (api.titleBar === "buttons") {
  el("caption").hidden = false;
  el("window-minimize").onclick = () => void api.windowControl("minimize");
  el("window-maximize").onclick = () =>
    void api.windowControl("toggle-maximize");
  el("window-close").onclick = () => void api.windowControl("close");
  api.onMaximizedChange((maximized) => {
    el("window-maximize").innerHTML = maximized ? restoreIcon : maximizeIcon;
    el("window-maximize").setAttribute(
      "aria-label",
      maximized ? "이전 크기로" : "최대화",
    );
  });
}
// The Electron app before bridge version 7 draws its window buttons over the bar instead.
const overlay = (navigator as any).windowControlsOverlay;
const updateOverlay = () =>
  document.body.classList.toggle("wco", !!overlay?.visible);
updateOverlay();
overlay?.addEventListener?.("geometrychange", updateOverlay);

// ---- the settings that only an app has ----
el("menu-address").hidden = el("state-address").hidden = !appMode;
el("menu-address").onclick = el("state-address").onclick = () =>
  void api.openSetup();
// The update entries exist only where the app has an updater.
function showUpdateReady(version: string) {
  el("menu-restart").hidden = !version;
  el("menu-restart").textContent = `다시 시작해서 업데이트 (v${version})`;
}
void api
  .updateState()
  .then((state) => {
    el("menu-update").hidden = !state.supported;
    showUpdateReady(state.ready);
  })
  .catch(() => {});
api.onUpdateReady(showUpdateReady);
el("menu-update").onclick = () => void api.checkUpdate().catch(() => {});
el("menu-restart").onclick = () => void api.restartUpdate().catch(() => {});

const manage = createManage(() => home);
const home: Home = createHome({
  open: (target) => viewer.open(target),
  manage: (device) => manage.open(device),
});
const viewer = createViewer(home);
// Measurement mode: does nothing unless the address has #measure (src/measure.ts).
initMeasure({ hash: location.hash, ...viewer.measure });
void home.refresh();
