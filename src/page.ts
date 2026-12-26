// The page's markup and the few helpers every screen uses. It is the first module of the
// page to run, so the others find their elements.
import {
  appMark,
  backIcon,
  chevronIcon,
  closeIcon,
  fullscreenIcon,
  keyboardIcon,
  maximizeIcon,
  minimizeIcon,
  pasteIcon,
  plusIcon,
  settingsIcon,
} from "./icons";
import "./style.css";

// The Mac agent's install guide, opened in the OS browser (the app sends links there).
const INSTALL_GUIDE =
  "https://github.com/WONJUNE-LEE/gome-remote#the-mac-agent";
const KEY_HELP =
  "설치 마지막에 한 번 표시된 43자 키를 붙여 넣으세요. 키는 서버에만 저장되고 다시 보여 주지 않습니다.";
const LOGIN_HELP =
  "원격 로그인(RDP) 값입니다(데스크톱 계정 비밀번호가 아닙니다).";

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <header id="topbar" class="topbar">
    ${appMark}
    <div id="bar-home" class="bar-home">Gome Remote</div>
    <div id="bar-session" class="bar-session" hidden>
      <button id="switch-button" class="bar-target" aria-haspopup="dialog" aria-expanded="false" title="기기 바꾸기"><span class="dot"></span><span id="session-title" class="session-title"></span><span id="session-state" class="session-state"></span>${chevronIcon}</button>
      <nav class="bar-tools" aria-label="원격 도구">
        <button id="paste-remote" class="icon-button" title="붙여넣기" aria-label="붙여넣기" disabled>${pasteIcon}</button>
        <button id="text-input" class="icon-button" title="텍스트 입력" aria-label="텍스트 입력" disabled>${keyboardIcon}</button>
        <label id="resolution-field" class="bar-select" title="해상도"><select id="resolution" aria-label="해상도"><option value="auto">자동 해상도</option><option value="1440x900">1440 × 900</option><option value="1920x1080">1920 × 1080</option><option value="2560x1440">2560 × 1440</option></select>${chevronIcon}</label>
        <button id="fullscreen" class="icon-button" title="전체 화면 (F11)" aria-label="전체 화면">${fullscreenIcon}</button>
        <span class="bar-separator" aria-hidden="true"></span>
        <button id="disconnect" class="plain">연결 끊기</button>
      </nav>
    </div>
    <div id="caption" class="caption" hidden>
      <button id="window-minimize" aria-label="최소화">${minimizeIcon}</button>
      <button id="window-maximize" aria-label="최대화">${maximizeIcon}</button>
      <button id="window-close" class="caption-close" aria-label="닫기">${closeIcon}</button>
    </div>
  </header>
  <section id="home" class="home" hidden>
    <div class="home-inner">
      <div class="home-head">
        <h1 id="home-title"></h1>
        <button id="add-device">${plusIcon}<span>기기 추가</span></button>
        <div class="menu-wrap">
          <button id="menu-button" class="icon-button" aria-label="설정" aria-haspopup="menu" aria-expanded="false">${settingsIcon}</button>
          <div id="menu" class="menu" role="menu" hidden>
            <button id="menu-refresh" role="menuitem">새로고침</button>
            <button id="menu-address" role="menuitem" hidden>서버 주소 바꾸기</button>
            <button id="menu-update" role="menuitem" hidden>업데이트 확인</button>
            <button id="menu-restart" role="menuitem" hidden></button>
          </div>
        </div>
      </div>
      <div id="devices" class="wall"></div>
    </div>
  </section>
  <section id="device" class="device-page" hidden>
    <div class="device-page-inner">
      <button id="device-back" class="plain back-link">${backIcon}<span>기기</span></button>
      <div id="device-head" class="device-head">
        <h1 id="device-title"></h1>
        <span class="device-state"><span class="dot"></span><span id="device-word"></span></span>
      </div>
      <form id="device-form" class="device-form">
        <div class="field-row"><label for="device-name">이름</label><input id="device-name" type="text" maxlength="100" required autocomplete="off" /><button id="device-save" type="submit">이름 저장</button></div>
        <div class="field-row"><span class="field-name">연결 방식</span><span id="device-kind"></span></div>
        <div class="field-row"><span class="field-name">주소</span><span class="field-value"><span id="device-address"></span><span class="help">주소가 바뀌었으면 기기를 지우고 다시 추가하세요.</span></span></div>
        <div class="field-row"><span id="credential-title" class="field-name"></span><span id="credential-note" class="help"></span><button id="credential-change" type="button">바꾸기</button></div>
        <div id="device-vnc" class="field-row" hidden><span class="field-name">화면 공유(VNC)</span><span class="help">에이전트를 쓸 수 없을 때 쓰는 다른 연결입니다.</span><button id="device-vnc-manage" type="button">설정</button></div>
        <div class="field-row"><span class="field-name">기기 삭제</span><span class="help">목록과 저장된 로그인 정보를 지웁니다. 기기 자체는 건드리지 않습니다.</span><button id="device-delete" type="button" class="danger-quiet">삭제</button></div>
        <p id="device-error" class="form-error" role="alert" hidden></p>
      </form>
    </div>
  </section>
  <section id="state" class="state">
    <div class="state-card">
      <div id="state-spinner" class="spinner" role="status" aria-label="불러오는 중"></div>
      <h2 id="state-title" hidden></h2>
      <div id="state-actions" class="actions" hidden>
        <button id="state-address" hidden>서버 주소 바꾸기</button>
        <button id="state-retry" class="primary">다시 시도</button>
      </div>
    </div>
  </section>
  <section id="session" class="session" hidden>
    <div id="viewport" class="viewport">
      <div id="notice" class="notice" role="status" hidden></div>
      <div id="file-progress" class="file-progress" hidden><span id="file-progress-text" role="status"></span><progress id="file-progress-bar" max="1" aria-label="보낸 양"></progress><button id="file-cancel">취소</button></div>
      <div id="overlay" class="overlay" tabindex="-1">
        <h2 id="overlay-title"></h2>
        <div id="overlay-spinner" class="overlay-progress" role="status"><span class="spinner small"></span><span>원격 화면을 여는 중입니다</span></div>
        <p id="overlay-detail" hidden>작업은 그대로 남아 있습니다</p>
        <p id="overlay-note" hidden>다음 화면에서 Ubuntu 계정 비밀번호를 입력합니다. 열어 둔 창은 연결을 끊어도 그대로 남습니다.</p>
        <div id="overlay-cancel-row" class="actions">
          <button id="overlay-cancel">취소</button>
        </div>
        <div id="overlay-actions" class="actions" hidden>
          <button id="overlay-back">목록으로</button>
          <button id="overlay-reconnect" class="primary">다시 연결</button>
        </div>
      </div>
      <img id="backdrop" class="backdrop" alt="" hidden />
      <div id="display" class="display"></div>
    </div>
    <div id="switcher-cover" class="switcher-cover" hidden></div>
    <div id="switcher" class="switcher" role="dialog" aria-label="기기 바꾸기" hidden></div>
  </section>
  <div id="toast" class="toast" role="status" hidden><span id="toast-text"></span><button id="toast-reconnect">다시 연결</button></div>
  <dialog id="viewer-error"><p id="viewer-error-text"></p><div class="actions"><button data-close="viewer-error">닫기</button></div></dialog>
  <dialog id="add-dialog" class="sheet" aria-labelledby="add-title"><form id="add-form">
    <div class="sheet-head"><h2 id="add-title">기기 추가</h2><span id="add-step" class="muted">1 / 2</span></div>
    <div id="add-kind" class="sheet-body">
      <div class="field"><label for="add-name">이름</label><input id="add-name" type="text" maxlength="100" required placeholder="예: 사무실 Mac" autocomplete="off" /></div>
      <fieldset class="kinds"><legend>종류</legend>
        <label class="kind-card"><input id="kind-mac-radio" type="radio" name="kind" value="mac-agent" checked /><span class="kind-text"><span class="kind-name">Mac</span><span class="help">Mac에 Gome 에이전트를 설치하고, 설치 때 나온 연결 키를 붙여 넣습니다.</span></span></label>
        <label class="kind-card"><input id="kind-linux-radio" type="radio" name="kind" value="linux-rdp" /><span class="kind-text"><span class="kind-name">Ubuntu / Linux</span><span class="help">다른 컴퓨터의 데스크톱에 원격 로그인(RDP)으로 연결합니다.</span></span></label>
        <label id="kind-ubuntu" class="kind-card"><input id="kind-ubuntu-radio" type="radio" name="kind" value="ubuntu-local" /><span class="kind-text"><span class="kind-name">이 서버 (Ubuntu)</span><span class="help">Gome Remote 게이트웨이가 도는 서버입니다. 로그인 화면부터 원격으로 다룰 수 있습니다.</span></span></label>
      </fieldset>
    </div>
    <fieldset id="add-mac" class="sheet-body" hidden disabled><ol class="steps">
      <li><div class="field"><label for="add-address">Mac의 Tailscale 주소</label><input id="add-address" type="text" required placeholder="예: 100.64.0.20" autocomplete="off" spellcheck="false" /></div></li>
      <li><div class="field"><span class="field-label">Mac에 에이전트 설치</span><span class="help">Mac의 터미널에서 설치하고, 화면 기록과 손쉬운 사용 권한을 허용합니다. <a href="${INSTALL_GUIDE}" target="_blank" rel="noopener noreferrer">설치 안내 보기</a></span></div></li>
      <li><div class="field"><label for="add-key">연결 키</label><span class="help">${KEY_HELP}</span><input id="add-key" type="password" required autocomplete="off" spellcheck="false" /></div></li>
    </ol></fieldset>
    <fieldset id="add-linux" class="sheet-body" hidden disabled>
      <div class="field"><label for="add-linux-address">Tailscale 주소</label><span class="help">그 컴퓨터에서 원격 로그인을 켜고, 이 서버의 접속을 허용해 두어야 합니다.</span><input id="add-linux-address" type="text" required placeholder="예: 100.64.0.10" autocomplete="off" spellcheck="false" /></div>
    </fieldset>
    <fieldset id="add-login" class="sheet-body" hidden disabled>
      <div class="field"><label for="add-username">사용자 이름</label><input id="add-username" type="text" required autocomplete="off" spellcheck="false" /></div>
      <div class="field"><label for="add-password">비밀번호</label><span class="help">${LOGIN_HELP}</span><input id="add-password" type="password" required autocomplete="new-password" /></div>
    </fieldset>
    <p id="add-error" class="form-error" role="alert" hidden></p>
    <div id="add-footer" class="sheet-foot"><button id="add-back" type="button">취소</button><button id="add-submit" class="primary" type="submit">다음</button></div>
  </form></dialog>
  <dialog id="credential-dialog" class="sheet" aria-labelledby="credential-heading"><form id="credential-form">
    <div class="sheet-head"><h2 id="credential-heading"></h2></div>
    <fieldset id="credential-key" class="sheet-body">
      <div class="field"><label for="credential-key-input">연결 키</label><span class="help">${KEY_HELP}</span><input id="credential-key-input" type="password" required autocomplete="off" spellcheck="false" /></div>
    </fieldset>
    <fieldset id="credential-login" class="sheet-body">
      <div class="field"><label for="credential-username">사용자 이름</label><input id="credential-username" type="text" autocomplete="off" spellcheck="false" /></div>
      <div class="field"><label for="credential-password">비밀번호</label><span id="credential-help" class="help">${LOGIN_HELP}</span><input id="credential-password" type="password" required autocomplete="new-password" /></div>
    </fieldset>
    <p id="credential-error" class="form-error" role="alert" hidden></p>
    <div class="sheet-foot"><button type="button" data-close="credential-dialog">취소</button><button id="credential-submit" class="primary" type="submit">저장</button></div>
  </form></dialog>
  <dialog id="delete-dialog" class="sheet" aria-labelledby="delete-heading">
    <div class="sheet-head"><h2 id="delete-heading"></h2></div>
    <div class="sheet-body"><p>목록과 저장된 로그인 정보를 지웁니다. 기기 자체는 건드리지 않습니다.</p></div>
    <p id="delete-error" class="form-error" role="alert" hidden></p>
    <div class="sheet-foot"><button type="button" data-close="delete-dialog">취소</button><button id="delete-confirm" class="danger">삭제</button></div>
  </dialog>
  <dialog id="text-dialog" class="sheet" aria-labelledby="text-title"><form id="text-form">
    <div class="sheet-head"><h2 id="text-title">원격 화면에 텍스트 입력</h2></div>
    <div class="sheet-body"><p class="help">원격 앱의 입력 위치를 먼저 선택하세요</p><textarea id="remote-text" rows="5" maxlength="4000" aria-label="보낼 텍스트"></textarea></div>
    <p id="text-error" class="form-error" role="alert" hidden>연결이 끊겨 입력하지 못했습니다. 쓴 글은 남아 있으니 다시 연결한 뒤 입력하세요.</p>
    <div class="sheet-foot"><button type="button" data-close="text-dialog">취소</button><button class="primary" type="submit">입력</button></div>
  </form></dialog>
`;

export function el<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}
export const field = (id: string) => el<HTMLInputElement>(id);
export const dialog = (id: string) => el<HTMLDialogElement>(id);
document
  .querySelectorAll<HTMLButtonElement>("[data-close]")
  .forEach((button) => {
    button.onclick = () => dialog(button.dataset.close!).close();
  });

const SCREENS = ["home", "device", "state", "session"] as const;
export function showScreen(screen: (typeof SCREENS)[number]) {
  for (const name of SCREENS) el(name).hidden = name !== screen;
  el("bar-home").hidden = screen === "session";
  el("bar-session").hidden = screen !== "session";
}

// A short, non-blocking message over the remote picture.
const NOTICE_MS = 4000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function hideNotice() {
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  noticeTimer = undefined;
  el("notice").hidden = true;
  el("notice").textContent = "";
}
export function showNotice(text: string) {
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  el("notice").textContent = text;
  el("notice").hidden = false;
  noticeTimer = setTimeout(hideNotice, NOTICE_MS);
}

// The files on their way to the remote computer; without a text the last one stays.
export function showFileProgress(text?: string, fraction?: number) {
  el("file-progress").hidden = fraction === undefined;
  if (text) el("file-progress-text").textContent = text;
  el<HTMLProgressElement>("file-progress-bar").value = fraction ?? 0;
}

// A message at the bottom of the list, with a 다시 연결 button when `reconnect` is given.
const TOAST_MS = 6000;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function hideToast() {
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = undefined;
  el("toast").hidden = true;
}
export function showToast(text: string, reconnect?: () => void) {
  hideToast();
  el("toast-text").textContent = text;
  el("toast-reconnect").hidden = !reconnect;
  el("toast-reconnect").onclick = () => {
    hideToast();
    reconnect?.();
  };
  el("toast").hidden = false;
  toastTimer = setTimeout(hideToast, TOAST_MS);
}
