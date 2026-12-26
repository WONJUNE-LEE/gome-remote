declare module "*vendor/guacamole.js" {
  const Guacamole: any;
  export default Guacamole;
}
// What the gateway tells about a Mac agent (server/agent-client.js normaliseStatus).
interface AgentTargetState {
  issue: "none" | "permission" | "locked" | "suspect";
  display: "ok" | "asleep" | "none";
  lastCaptureAt: number | null;
}
interface Target {
  id: string;
  name: string;
  platform: "linux" | "mac" | "windows";
  protocol: "rdp" | "vnc" | "agent";
  profile?: "gnome-remote-login";
  // Not secret: shown read only on the device page.
  hostname: string;
  persistent: boolean;
  online: boolean;
  ready: boolean;
  // Files can be pasted into it.
  files?: true;
  // Present for an online agent target only.
  agent?: AgentTargetState;
}
// What the add dialog and the 바꾸기 dialog send; never stored in the page.
type TargetCredential =
  { agentToken: string } | { username?: string; password: string };
interface NewTarget {
  name: string;
  // "ubuntu-local" is the gateway's own server; the others are reached at `hostname`.
  kind: "mac-agent" | "linux-rdp" | "ubuntu-local";
  hostname?: string;
  credential?: TargetCredential;
}
interface ConnectInput {
  targetId: string;
  width: number;
  height: number;
}
interface ViewerState {
  open: boolean;
  connected: boolean;
  protocol: "rdp" | "vnc" | "agent" | null;
  resolution: string;
}
// Functions the desktop app contributes to the page it shows. The page needs version 7 (the
// Rust app); later versions only add members.
type WindowControl = "minimize" | "toggle-maximize" | "close" | "drag";
type CapturedKey = { type: "keydown" | "keyup" } & KeyboardEventInit;
type ClipboardRead =
  | {
      ok: true;
      text: string;
      concealed: boolean;
      // Version 8: files were copied, not text.
      files?: { id: string; count: number };
    }
  | { ok: false; reason: "unfocused" | "failed" };
type ClipboardWrite =
  | { ok: true; concealed: boolean }
  | { ok: false; reason: "unfocused" | "failed" | "too-large" };
interface NativeBridge {
  fullscreen(enabled: boolean): Promise<void>;
  fullscreenState(): Promise<boolean>;
  onFullscreenChange(callback: (enabled: boolean) => void): () => void;
  viewerState(state: ViewerState): Promise<void>;
  onViewerAction(callback: (action: string) => void): () => void;
}
interface DesktopBridge extends NativeBridge {
  bridgeVersion?: number;
  openSetup(): Promise<void>;
  // Answered only while the window has focus.
  readClipboard(): Promise<ClipboardRead>;
  writeClipboard(
    text: string,
    opts?: { concealed?: boolean },
  ): Promise<ClipboardWrite>;
  // Version 8. Sends the files readClipboard told of to a target's clipboard; no error when
  // it was cancelled. `again`: its clipboard still holds what was sent last.
  sendFiles?(
    target: string,
    files: string,
    again: boolean,
  ): Promise<{ ok: true } | { ok: false; error?: string }>;
  cancelFiles?(): Promise<void>;
  onFileProgress?(
    callback: (progress: { sent: number; total: number }) => void,
  ): () => void;
  updateState(): Promise<UpdateState>;
  checkUpdate(): Promise<void>;
  restartUpdate(): Promise<void>;
  onUpdateReady(callback: (version: string) => void): () => void;
  // A loopback UDP port that leads to a tailnet address, or null when the gateway is not
  // reached through the app's own node.
  mediaRelay(address: string, port: number): Promise<number | null>;
  // "buttons": the window has none, the page draws them (Windows). "inset": the
  // system's buttons sit over the left end of the page's bar (Mac).
  titleBar: "buttons" | "inset";
  windowControl(action: WindowControl): Promise<void>;
  // Also called once with the current state.
  onMaximizedChange(callback: (maximized: boolean) => void): () => void;
  // True only on Windows. While capture is on and the window is in front, the system's keys
  // arrive through onCapturedKey as the values of a KeyboardEvent.
  keyCaptureSupported: boolean;
  keyCapture(on: boolean): Promise<boolean>;
  onCapturedKey(callback: (event: CapturedKey) => void): () => void;
}
// `supported`: the app has an updater (packaged); `ready`: the downloaded version waiting
// for a restart, or "".
interface UpdateState {
  supported: boolean;
  ready: string;
}
interface Window {
  desktop?: DesktopBridge;
}
declare module "*.css";
