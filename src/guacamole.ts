// An RDP or VNC session through the gateway's guacd: the Guacamole client drawn into one
// focusable surface, and the page's keyboard, mouse and clipboard turned into its messages.
import Guacamole from "../vendor/guacamole.js";
import {
  CAPS_LOCK_KEYSYM,
  HANGUL_KEYSYM,
  RIGHT_ALT_KEYSYM,
  swapKeysym,
} from "./agent-input";
import { MAX_CLIPBOARD_BYTES, utf8Length } from "./clipboard-sync";
import type { RemoteSession } from "./remote-session";

export interface GuacamoleDeps {
  // Asks the gateway for a one-time ticket.
  connect(): Promise<{ ticket: string; websocket: string }>;
  viewport: HTMLElement;
  toMac: boolean;
  clientIsMac: boolean;
  // Input is sent only while the session is connected.
  active(): boolean;
  onConnected(): void;
  onEnded(): void;
  // Everything sent to the remote waits behind a paste in progress (the paste barrier).
  // `paste`: this is the paste key going down.
  gate(run: () => void, paste?: boolean): void;
  // Answers whether the key pastes.
  onPasteKey(event: KeyboardEvent): boolean | undefined;
  // Set only where there is a local clipboard; otherwise the remote one is not handled.
  // `undefined` is a text over the size limit.
  onClipboard?(text: string | undefined): void;
  // sendText put this text on the remote clipboard.
  onTextSent(text: string): void;
}
export interface GuacamoleSession extends RemoteSession {
  readonly client: any;
  // Scales the picture to the viewport.
  fit(): void;
  picture(): HTMLCanvasElement | undefined;
}

const V = 0x76;
// Shift, Control, Caps Lock, Meta, Alt, Super and Hyper, and AltGr.
const isModifier = (keysym: number) =>
  (keysym >= 0xffe1 && keysym <= 0xffee) || keysym === 0xfe03;

export function createGuacamoleSession(deps: GuacamoleDeps): GuacamoleSession {
  const { toMac, gate } = deps;
  const swapKeys = toMac && !deps.clientIsMac;
  // A Mac's Caps Lock is its 한/영 key (Caps Lock으로 ABC 입력 소스 전환): on a computer
  // that is not a Mac it is the Hangul key.
  const capsLockIsHangul = !toMac && deps.clientIsMac;
  const surface = document.createElement("div");
  surface.tabIndex = 0;
  surface.className = "remote-surface";
  surface.setAttribute("aria-label", "원격 데스크톱 화면");

  let client: any;
  let keyboard: any;
  let mouseState: any;
  let closed = false;

  const whenActive = (run: () => void, paste = false) =>
    gate(() => {
      if (deps.active()) run();
    }, paste);
  const press = (...keysyms: number[]) => {
    for (const keysym of keysyms) client.sendKeyEvent(1, keysym);
    for (const keysym of keysyms.reverse()) client.sendKeyEvent(0, keysym);
  };
  const fit = () => {
    const display = client?.getDisplay();
    if (!display?.getWidth() || !display.getHeight()) return;
    display.scale(
      Math.min(
        deps.viewport.clientWidth / display.getWidth(),
        deps.viewport.clientHeight / display.getHeight(),
      ),
    );
  };
  // What the remote computer receives for a keysym; undefined sends nothing.
  const remoteKeysym = (keysym: number) => {
    if (toMac) return swapKeysym(keysym, swapKeys);
    if (keysym === HANGUL_KEYSYM) return RIGHT_ALT_KEYSYM;
    if (keysym === CAPS_LOCK_KEYSYM && capsLockIsHangul) return undefined;
    return keysym;
  };
  function release() {
    keyboard?.reset();
    if (mouseState && deps.active())
      whenActive(() =>
        client.sendMouseState(
          {
            ...mouseState,
            left: false,
            middle: false,
            right: false,
            up: false,
            down: false,
          },
          true,
        ),
      );
    surface.classList.remove("remote-pointer-active");
  }

  function listenToMouse(display: any) {
    const mouse = new Guacamole.Mouse(display.getElement());
    mouse.onmousedown =
      mouse.onmouseup =
      mouse.onmousemove =
        (state: any) => {
          if (!deps.active()) return;
          surface.classList.add("remote-pointer-active");
          mouseState = state;
          surface.focus({ preventScroll: true });
          // Guacamole.Mouse reuses and mutates one state object (a wheel step presses and
          // releases in one go): a held event must keep the state it had.
          const snapshot = { ...state };
          whenActive(() => client.sendMouseState(snapshot, true));
        };
    mouse.onmouseout = () => surface.classList.remove("remote-pointer-active");
    // Guacamole deduplicates moves to the last coordinate, including re-entry.
    surface.addEventListener("mouseenter", () => {
      if (deps.active()) surface.classList.add("remote-pointer-active");
    });
  }

  function listenToKeyboard() {
    // The key that went down last pastes.
    let pasteKey = false;
    // Before the Guacamole keyboard's own listener, so the paste barrier is open when that one
    // sends the V: registered first, and for the capture phase as it is.
    surface.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        pasteKey = false;
        try {
          pasteKey = deps.onPasteKey(event) === true;
        } catch {
          // the paste decision failing must not lose the key
        }
      },
      true,
    );
    // Chromium on a Mac reports Caps Lock as one keydown when the lock turns on and one
    // keyup when it turns off, and Guacamole drops that keyup, so the page reads both
    // events itself: each is one press of the key.
    if (capsLockIsHangul)
      for (const type of ["keydown", "keyup"])
        surface.addEventListener(type, (event: Event) => {
          const { code, key } = event as KeyboardEvent;
          if (code === "CapsLock" || key === "CapsLock")
            whenActive(() => press(RIGHT_ALT_KEYSYM));
        });
    keyboard = new Guacamole.Keyboard(surface);
    // Guacamole may press the modifiers it had missed first, in the event of the V.
    const send = (down: 0 | 1) => (keysym: number) => {
      const sent = remoteKeysym(keysym);
      if (sent === undefined) return;
      const paste = down === 1 && pasteKey && !isModifier(sent);
      whenActive(() => client.sendKeyEvent(down, sent), paste);
    };
    const keyDown = send(1);
    keyboard.onkeydown = (keysym: number) => {
      keyDown(keysym);
      return false;
    };
    keyboard.onkeyup = send(0);
    surface.addEventListener("blur", release);
  }

  // The remote computer's clipboard text, handed over once it is complete.
  function readClipboard(stream: any, mimetype: string) {
    if (mimetype !== "text/plain") return;
    const reader = new Guacamole.StringReader(stream);
    let text = "";
    let tooLarge = false;
    reader.ontext = (chunk: string) => {
      // 64 KiB of UTF-8 is at most that many UTF-16 units: beyond it, stop collecting.
      if (tooLarge) return;
      text += chunk;
      if (text.length > MAX_CLIPBOARD_BYTES) {
        tooLarge = true;
        text = "";
      }
    };
    reader.onend = () => {
      if (closed) return;
      tooLarge ||= utf8Length(text) > MAX_CLIPBOARD_BYTES;
      deps.onClipboard?.(tooLarge ? undefined : text);
    };
  }
  function sendClipboard(text: string): "sent" | "closed" {
    if (closed || !client) return "closed";
    try {
      const writer = new Guacamole.StringWriter(
        client.createClipboardStream("text/plain"),
      );
      writer.sendText(text);
      writer.sendEnd();
      return "sent";
    } catch {
      return "closed";
    }
  }
  // The keys that paste on the remote computer: Command (Meta) on a Mac, Control elsewhere.
  const pasteShortcut = () => {
    if (client) press(toMac ? 0xffe7 : 0xffe3, V);
  };

  return {
    element: surface,
    get client() {
      return client;
    },
    fit,
    picture: () => client?.getDisplay().flatten(),
    async start() {
      const { ticket, websocket } = await deps.connect();
      if (closed) return;
      const tunnel = new Guacamole.WebSocketTunnel(websocket);
      client = new Guacamole.Client(tunnel);
      const display = client.getDisplay();
      // Incoming server mouse instructions can reattach the cursor layer. CSS owns
      // final visibility so delayed messages cannot steal local cursor ownership.
      display.getCursorLayer().getElement().classList.add("remote-cursor");
      surface.append(display.getElement());
      display.onresize = fit;
      if (deps.onClipboard) client.onclipboard = readClipboard;
      listenToMouse(display);
      listenToKeyboard();
      const ended = () => {
        if (closed) return;
        surface.classList.remove("remote-connected");
        deps.onEnded();
      };
      client.onerror = tunnel.onerror = ended;
      client.onstatechange = (state: number) => {
        if (closed) return;
        if (state === 3) {
          surface.classList.add("remote-connected");
          deps.onConnected();
          fit();
        } else if (state === 5) ended();
      };
      client.connect(`ticket=${encodeURIComponent(ticket)}`);
    },
    sendSize: (width, height) => client?.sendSize(width, height),
    // Through the clipboard, which carries characters the remote keyboard layout lacks.
    sendText(text) {
      if (sendClipboard(text) !== "sent") return false;
      deps.onTextSent(text);
      pasteShortcut();
      return true;
    },
    sendClipboard,
    pasteShortcut,
    release,
    focus: () => surface.focus({ preventScroll: true }),
    close() {
      if (closed) return;
      closed = true;
      if (!client) return;
      client.onstatechange = client.onerror = null;
      client.disconnect();
    },
  };
}
