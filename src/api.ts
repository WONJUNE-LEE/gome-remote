// The page is served by the gateway, so every request is same-origin. Tailscale Serve
// adds the caller's identity; the page sends no token and no credentials of its own.
export const REQUIRED_BRIDGE_VERSION = 1;
export const FORBIDDEN_TEXT = "이 기기의 Tailscale 계정으로는 쓸 수 없습니다";
export const UNREACHABLE_TEXT = "서버에 연결할 수 없습니다";

export class ApiError extends Error {
  kind: "unreachable" | "forbidden" | "failed";
  status: number;
  // The gateway's machine-readable reason, when it gave one (agent refusals: "permission",
  // "locked", "setup", "unavailable").
  code?: string;
  constructor(
    kind: "unreachable" | "forbidden" | "failed",
    message: string,
    status = 0,
    code?: string,
  ) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

// Bridge version 1 or later means the page runs inside the desktop app. Anything else,
// including an older app without a version, is treated as an ordinary browser.
export const bridgeVersion = window.desktop?.bridgeVersion ?? 0;
export const appMode = bridgeVersion >= REQUIRED_BRIDGE_VERSION;
// Bridge version 4 adds readClipboard and writeClipboard. An app with a lower bridge gets
// no clipboard sync, and the page never falls back to navigator.clipboard inside the app.
export const clipboardBridge = appMode && bridgeVersion >= 4;
// An app with bridge version 1 rejects the "auto" resolution in viewerState, so only
// browsers and newer apps may offer it.
export const autoResolution = !appMode || window.desktop!.bridgeVersion! >= 2;
// Bridge version 3 knows the protocol "agent" in viewerState. An older app rejects it, and
// the menu behaves as for RDP (the resolution can be changed), so it is told "rdp".
const bridgeKnowsAgent = (window.desktop?.bridgeVersion ?? 0) >= 3;
export function forBridge(state: ViewerState): ViewerState {
  return state.protocol === "agent" && !bridgeKnowsAgent
    ? { ...state, protocol: "rdp" }
    : state;
}

async function request<T>(
  path: string,
  input?: unknown,
  method = input ? "POST" : "GET",
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      signal: AbortSignal.timeout(12_000),
      ...(input
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          }
        : {}),
    });
  } catch {
    throw new ApiError("unreachable", UNREACHABLE_TEXT);
  }
  // The device management writes answer 204 with no body.
  if (response.status === 204) return undefined as T;
  let result: any;
  try {
    result = await response.json();
  } catch {
    result = undefined;
  }
  if (response.status === 403 && result?.code === "login")
    throw new ApiError("forbidden", FORBIDDEN_TEXT, 403);
  // A stopped gateway makes Tailscale Serve answer 502 with an HTML page.
  if (!result || response.status >= 502)
    throw new ApiError("unreachable", UNREACHABLE_TEXT, response.status);
  if (!response.ok)
    throw new ApiError(
      "failed",
      result.error || "연결 요청이 실패했습니다.",
      response.status,
      typeof result.code === "string" ? result.code : undefined,
    );
  return result as T;
}

let fullscreenTarget = false;
let fullscreenTransition: Promise<void> | undefined;
const browserNative: NativeBridge = {
  async viewerState() {},
  onViewerAction() {
    return () => {};
  },
  fullscreen(enabled) {
    fullscreenTarget = enabled;
    if (!fullscreenTransition) {
      // Start synchronously to preserve the browser's user activation requirement.
      fullscreenTransition = (async () => {
        while (!!document.fullscreenElement !== fullscreenTarget) {
          if (fullscreenTarget)
            await document.documentElement.requestFullscreen();
          else await document.exitFullscreen();
        }
      })().finally(() => {
        fullscreenTransition = undefined;
      });
    }
    return fullscreenTransition;
  },
  async fullscreenState() {
    return !!document.fullscreenElement;
  },
  onFullscreenChange(callback) {
    const listener = () => callback(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", listener);
    return () => document.removeEventListener("fullscreenchange", listener);
  },
};
const native: NativeBridge = appMode ? window.desktop! : browserNative;

export const api = {
  targets: () => request<{ targets: Target[] }>("/api/targets"),
  async connect(input: ConnectInput) {
    const result = await request<{ ticket: string }>("/api/sessions", input);
    return {
      ...result,
      websocket: `${location.origin.replace(/^http/, "ws")}/tunnel`,
    };
  },
  // Device management (the gateway's /api/targets writes). Secrets go in the body only;
  // the gateway never sends them back.
  addTarget: (input: NewTarget) =>
    request<{ target: Target }>("/api/targets", input),
  renameTarget: (id: string, name: string) =>
    request<{ target: Target }>(
      `/api/targets/${encodeURIComponent(id)}`,
      { name },
      "PATCH",
    ),
  setCredential: (id: string, credential: TargetCredential) =>
    request<void>(
      `/api/targets/${encodeURIComponent(id)}/credential`,
      credential,
      "PUT",
    ),
  deleteTarget: (id: string) =>
    request<void>(
      `/api/targets/${encodeURIComponent(id)}`,
      undefined,
      "DELETE",
    ),
  // Relays the page's WebRTC offer to the Mac agent through the gateway.
  agentSession: (input: ConnectInput & { sdp: string }) =>
    request<{ sdp: string }>("/api/agent-sessions", input),
  // Set in an app with its own Tailscale node (bridge version 6); browsers and older apps
  // reach the Mac agent's address themselves.
  mediaRelay:
    bridgeVersion >= 6
      ? (address: string, port: number) =>
          window.desktop!.mediaRelay!(address, port)
      : undefined,
  fullscreen: (enabled: boolean) => native.fullscreen(enabled),
  fullscreenState: () => native.fullscreenState(),
  onFullscreenChange: (callback: (enabled: boolean) => void) =>
    native.onFullscreenChange(callback),
  viewerState: (state: ViewerState) => native.viewerState(forBridge(state)),
  onViewerAction: (callback: (action: string) => void) =>
    native.onViewerAction(callback),
  // True only in the Windows app (bridge 4 with the key lock); browsers never have it.
  keyLockSupported: appMode && window.desktop!.keyLockSupported === true,
  keyLock: (on: boolean) =>
    appMode && window.desktop!.keyLock
      ? window.desktop!.keyLock(on)
      : Promise.resolve(false),
  // Bridge version 7 (the Rust app): the page's top bar is the window's title bar, and on
  // Windows the app hands over the system's keys while the page asks for them.
  titleBar: appMode ? window.desktop!.titleBar : undefined,
  windowControl: (action: WindowControl) =>
    window.desktop!.windowControl!(action),
  onMaximizedChange: (callback: (maximized: boolean) => void) =>
    window.desktop!.onMaximizedChange!(callback),
  keyCaptureSupported: appMode && window.desktop!.keyCaptureSupported === true,
  keyCapture: (on: boolean) => window.desktop!.keyCapture!(on),
  onCapturedKey: (callback: (event: CapturedKey) => void) =>
    window.desktop!.onCapturedKey!(callback),
  // Only the app has an address to change; in a browser the address bar is the setting.
  openSetup: () => (appMode ? window.desktop!.openSetup() : Promise.resolve()),
  // The app's updater (bridge version 5). Browsers and older apps have none, and an
  // unpackaged app answers supported: false.
  updateState: (): Promise<UpdateState> =>
    appMode && window.desktop!.updateState
      ? window.desktop!.updateState()
      : Promise.resolve({ supported: false, ready: "" }),
  checkUpdate: () =>
    appMode && window.desktop!.checkUpdate
      ? window.desktop!.checkUpdate()
      : Promise.resolve(),
  restartUpdate: () =>
    appMode && window.desktop!.restartUpdate
      ? window.desktop!.restartUpdate()
      : Promise.resolve(),
  onUpdateReady: (callback: (version: string) => void) =>
    appMode && window.desktop!.onUpdateReady
      ? window.desktop!.onUpdateReady(callback)
      : () => {},
};
