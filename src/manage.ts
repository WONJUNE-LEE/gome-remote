// Device management: the add dialog, the device page and its two dialogs. Every write
// refreshes the list. Secret inputs are cleared after every request and whenever their
// dialog closes; nothing typed here is stored or logged by the page.
import { ApiError, api } from "./api";
import type { Home } from "./home";
import { dialog, el, field, showScreen, showToast } from "./page";
import { metaText, stateText, tileState, type Device } from "./tiles";

const SECRET_INPUTS = [
  "add-key",
  "add-password",
  "credential-key-input",
  "credential-password",
];
function clearSecrets() {
  for (const id of SECRET_INPUTS) field(id).value = "";
}
function showWriteError(id: string, error?: unknown) {
  el(id).textContent =
    error === undefined
      ? ""
      : error instanceof Error
        ? error.message
        : String(error);
  el(id).hidden = error === undefined;
}
function showFields(id: string, on: boolean) {
  const fields = el<HTMLFieldSetElement>(id);
  fields.hidden = fields.disabled = !on;
}
const credentialTitle = (target: Target) =>
  target.protocol === "agent"
    ? "연결 키"
    : target.protocol === "vnc"
      ? "화면 공유 계정"
      : "원격 로그인 계정";

export function createManage(home: () => Home) {
  // One write: its button is off while it runs, its error shows under the fields.
  // `onPartial`: a server failure may have written part of the change (an added device
  // without its key), so the list is read again to show what is really there.
  async function write(
    button: string,
    errorId: string,
    run: () => Promise<unknown>,
    onPartial?: (message: string) => void,
  ) {
    el<HTMLButtonElement>(button).disabled = true;
    showWriteError(errorId);
    try {
      await run();
      void home().refresh();
      return true;
    } catch (error) {
      showWriteError(errorId, error);
      const refused =
        error instanceof ApiError && error.status >= 400 && error.status < 500;
      if (onPartial && !refused) {
        void home().refresh();
        if (error instanceof Error) onPartial(error.message);
      }
      return false;
    } finally {
      clearSecrets();
      el<HTMLButtonElement>(button).disabled = false;
    }
  }

  // The add dialog. The gateway's own server is offered only while it is not in the list.
  let addStep: 1 | 2 = 1;
  const addKind = (): NewTarget["kind"] =>
    field("kind-mac-radio").checked
      ? "mac-agent"
      : field("kind-linux-radio").checked
        ? "linux-rdp"
        : "ubuntu-local";
  function showAddStep(step: 1 | 2) {
    addStep = step;
    const kind = addKind();
    el("add-kind").hidden = step !== 1;
    showFields("add-mac", step === 2 && kind === "mac-agent");
    showFields("add-linux", step === 2 && kind === "linux-rdp");
    showFields("add-login", step === 2 && kind !== "mac-agent");
    el("add-title").textContent =
      step === 1 ? "기기 추가" : `${field("add-name").value.trim()} 연결`;
    el("add-step").textContent = `${step} / 2`;
    el("add-back").textContent = step === 1 ? "취소" : "뒤로";
    el("add-submit").textContent = step === 1 ? "다음" : "추가";
    showWriteError("add-error");
  }
  function openAddDialog() {
    home().closeMenus();
    el("kind-ubuntu").hidden = home().targets.some(
      (t) => t.profile === "gnome-remote-login",
    );
    for (const id of [
      "add-name",
      "add-address",
      "add-linux-address",
      "add-username",
    ])
      field(id).value = "";
    clearSecrets();
    field("kind-mac-radio").checked = true;
    showAddStep(1);
    dialog("add-dialog").showModal();
    field("add-name").focus();
  }
  async function submitAdd() {
    const kind = addKind();
    if (addStep === 1) {
      showAddStep(2);
      field(
        {
          "mac-agent": "add-address",
          "linux-rdp": "add-linux-address",
          "ubuntu-local": "add-username",
        }[kind],
      ).focus();
      return;
    }
    const name = field("add-name").value.trim();
    const login = () => ({
      username: field("add-username").value.trim(),
      password: field("add-password").value,
    });
    const input: NewTarget =
      kind === "mac-agent"
        ? {
            name,
            kind,
            hostname: field("add-address").value.trim(),
            credential: { agentToken: field("add-key").value.trim() },
          }
        : kind === "linux-rdp"
          ? {
              name,
              kind,
              hostname: field("add-linux-address").value.trim(),
              credential: login(),
            }
          : { name, kind, credential: login() };
    const done = await write(
      "add-submit",
      "add-error",
      () => api.addTarget(input),
      // The server may have added the device without its key: the dialog closes and
      // the list says so.
      (message) => {
        dialog("add-dialog").close();
        showToast(message);
      },
    );
    if (done) dialog("add-dialog").close();
  }

  // The device page: rename, replace the login, delete. Kind and address are read only.
  let managed: Target | undefined;
  let managedVnc: Target | undefined;
  function open({ target, vnc }: Device) {
    if (!home().targets.includes(target)) return;
    home().leave();
    managed = target;
    managedVnc = vnc;
    const state = tileState(target);
    el("device-head").className = `device-head is-${state}`;
    el("device-title").textContent = target.name;
    el("device-word").textContent = stateText(target, state);
    field("device-name").value = target.name;
    el("device-kind").textContent = metaText(target);
    el("device-address").textContent =
      target.profile === "gnome-remote-login"
        ? `이 서버 (${target.hostname})`
        : target.hostname;
    el("credential-title").textContent = credentialTitle(target);
    el("credential-note").textContent = target.ready
      ? "서버에 저장됨. 저장된 값은 앱에 다시 보여 주지 않습니다."
      : "아직 저장되지 않았습니다.";
    el("device-vnc").hidden = !vnc;
    showWriteError("device-error");
    showScreen("device");
  }
  async function save() {
    const target = managed;
    if (!target) return;
    const name = field("device-name").value.trim();
    if (name === target.name) return showScreen("home");
    await write("device-save", "device-error", () =>
      api.renameTarget(target.id, name),
    );
  }
  function openCredentialDialog() {
    const target = managed;
    if (!target) return;
    const agentKind = target.protocol === "agent";
    showFields("credential-key", agentKind);
    showFields("credential-login", !agentKind);
    // A VNC login may have no user name; RDP needs one.
    field("credential-username").required = target.protocol !== "vnc";
    field("credential-username").value = "";
    clearSecrets();
    el("credential-help").hidden = target.protocol !== "rdp";
    el("credential-heading").textContent = `${credentialTitle(target)} 바꾸기`;
    showWriteError("credential-error");
    dialog("credential-dialog").showModal();
    field(agentKind ? "credential-key-input" : "credential-username").focus();
  }
  async function submitCredential() {
    const target = managed;
    if (!target) return;
    const username = field("credential-username").value.trim();
    const credential: TargetCredential =
      target.protocol === "agent"
        ? { agentToken: field("credential-key-input").value.trim() }
        : {
            ...(username ? { username } : {}),
            password: field("credential-password").value,
          };
    if (
      await write("credential-submit", "credential-error", () =>
        api.setCredential(target.id, credential),
      )
    )
      dialog("credential-dialog").close();
  }
  function openDeleteDialog() {
    if (!managed) return;
    el("delete-heading").textContent = `${managed.name} 삭제`;
    showWriteError("delete-error");
    dialog("delete-dialog").showModal();
  }
  async function confirmDelete() {
    const target = managed;
    if (!target) return;
    if (
      await write(
        "delete-confirm",
        "delete-error",
        () => api.deleteTarget(target.id),
        () => {},
      )
    )
      dialog("delete-dialog").close();
  }

  const submit = (id: string, run: () => Promise<void>) => {
    el<HTMLFormElement>(id).onsubmit = (event) => {
      event.preventDefault();
      void run();
    };
  };
  submit("add-form", submitAdd);
  submit("device-form", save);
  submit("credential-form", submitCredential);
  el("add-device").onclick = (event) => {
    event.stopPropagation();
    openAddDialog();
  };
  el("add-back").onclick = () =>
    addStep === 1 ? dialog("add-dialog").close() : showAddStep(1);
  el("device-back").onclick = () => showScreen("home");
  el("device-vnc-manage").onclick = () => {
    if (managedVnc) open({ target: managedVnc });
  };
  el("credential-change").onclick = openCredentialDialog;
  el("device-delete").onclick = openDeleteDialog;
  el("delete-confirm").onclick = () => void confirmDelete();
  for (const id of ["add-dialog", "credential-dialog"])
    el(id).addEventListener("close", clearSecrets);
  return { open };
}
