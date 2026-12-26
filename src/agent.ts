// The Mac agent session (spec D1, D3, D4, D5, D8): a receive-only WebRTC video, an `input`
// data channel back, and the page's keyboard and mouse turned into its messages. The
// offer goes to the gateway (`signal`), which relays it to the agent; media and input then
// flow directly between this page and the Mac over the tailnet. The Guacamole path in
// main.ts is not involved.
import {
  MAX_CLIPBOARD_MESSAGE_BYTES,
  contentRect,
  keyCode,
  swapCode,
  message,
  normalise,
  parseAgentMessage,
  preferredCodecs,
  splitText,
  utf8Length,
  wellFormed,
  wheelDelta,
  type AgentMessage,
  type Point,
} from "./agent-input";

// Reasons a session ends by itself; the page turns each into its own words.
export type EndReason = "disconnected" | "unsupported" | "timeout" | "replaced";

export interface AgentDeps {
  // Sends the page's offer to the gateway and resolves the agent's answer SDP.
  signal(offerSdp: string): Promise<{ sdp: string }>;
  // The app has its own Tailscale node: opens a loopback UDP port that leads to the agent's
  // address, or answers null when that address can be reached directly.
  relay?(address: string, port: number): Promise<number | null>;
  // The first picture is on screen.
  onFirstFrame(): void;
  // The session ended without the page asking for it (never called after close()).
  onEnded(reason: EndReason): void;
  // The clipboard paste barrier (src/clipboard-sync.ts) wraps every input message: while it
  // is closed `run` happens at once, while it is open `run` waits. Clipboard text, the
  // watch switch and the release at the end of the session do not go through it.
  // `paste`: this is the paste key going down.
  gate?(run: () => void, paste?: boolean): void;
  // The client is not a Mac: Alt is sent as Command and the Windows key as Option.
  swapKeys?: boolean;
  // A key-down is about to be sent (before it is): the paste barrier decides here.
  // Answers whether it is the paste shortcut.
  onPasteKey?(event: KeyboardEvent): boolean | undefined;
  // The input channel opened.
  onChannelOpen?(): void;
  // Anything the agent sends besides `replaced` (which ends the session by itself).
  onAgentMessage?(m: Exclude<AgentMessage, { type: "replaced" }>): void;
}

// Points the agent's answer at the app's relay: its one UDP host candidate becomes the
// loopback port the relay listens on.
export async function relayedAnswer(
  sdp: string,
  relay: NonNullable<AgentDeps["relay"]>,
): Promise<string> {
  const candidate = /^(a=candidate:\S+ \d+ udp \d+ )(\S+) (\d+)(?= typ host)/im;
  const found = candidate.exec(sdp);
  if (!found) return sdp;
  const port = await relay(found[2], Number(found[3]));
  return port === null
    ? sdp
    : sdp.replace(candidate, `${found[1]}127.0.0.1 ${port}`);
}

export interface FrameReport {
  frames: number;
  maxGapMs: number;
  gapsOver500ms: number;
  freezeCount: number | null;
}

export interface AgentSession {
  readonly element: HTMLElement;
  readonly video: HTMLVideoElement;
  // Rejects when the gateway refuses (the ApiError is the caller's to show); ends the
  // session through onEnded for everything that goes wrong afterwards.
  start(): Promise<void>;
  sendSize(width: number, height: number): void;
  sendText(text: string): boolean;
  // The local clipboard text for the Mac's pasteboard. Not gated. "too-large" when the
  // encoded message would not fit the channel (nothing is sent), "closed" when the channel
  // is not open. A lone surrogate is replaced by U+FFFD first.
  sendClipboard(
    text: string,
    concealed: boolean,
  ): "sent" | "too-large" | "closed";
  // Turns the Mac's pasteboard watch on or off. Not gated; nothing when the channel is closed.
  sendWatch(on: boolean): void;
  // The paste shortcut as the Mac knows it (Command+V), through the gate.
  pasteShortcut(): void;
  // Lets go of every key and button (blur, dialog, fullscreen, end).
  release(): void;
  focus(): void;
  close(): void;
  // For the measurement mode (#measure): a click at a fraction of the picture, and a
  // report of how steadily frames arrive.
  clickAt(fx: number, fy: number): void;
  watchFrames(durationMs: number): Promise<FrameReport>;
}

export const GATHER_LIMIT_MS = 1500;
export const FIRST_FRAME_LIMIT_MS = 20_000;
// A connection that has been "disconnected" this long without recovering is over; the
// browser itself takes about 15 s more to say "failed" (V4 measured 17.7 s).
export const DISCONNECTED_LIMIT_MS = 3000;
// A move is not sent while this much is queued in the channel: the pointer catches up
// with its newest position instead of replaying an old path.
const MAX_BUFFERED = 64 * 1024;
// How long after a button the moves stay on its channel: longer than it takes to repeat a packet.
const ORDERED_AFTER_BUTTON_MS = 250;
// The keys that hold a state of their own (they do get their keyup).
const MODIFIER_CODE = /^(Shift|Control|Alt|Meta)(Left|Right)$/;

export function createAgentSession(deps: AgentDeps): AgentSession {
  const surface = document.createElement("div");
  surface.tabIndex = 0;
  surface.className = "agent-surface";
  surface.setAttribute("aria-label", "원격 데스크톱 화면");
  const video = document.createElement("video");
  video.className = "agent-video";
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  surface.append(video);

  let pc: RTCPeerConnection | undefined;
  let channel: RTCDataChannel | undefined;
  // Opened by the agent (0.2.3 and later) for the pointer's moves: it does not repeat a lost
  // one, so the moves behind it do not wait.
  let moves: RTCDataChannel | undefined;
  let closed = false;
  let ended = false;
  let framed = false;
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  let lostTimer: ReturnType<typeof setTimeout> | undefined;
  const pressedButtons = new Set<number>();
  const pressedKeys = new Set<string>();
  let lastPoint = { x: 0.5, y: 0.5 };

  const open = () => channel?.readyState === "open";
  const sendNow = (text: string) => {
    if (open()) channel!.send(text);
  };
  // Input waits behind the paste barrier; whoever runs it later finds a closed channel
  // (a session that has ended) and sends nothing.
  const gated = (run: () => void, paste = false) =>
    (deps.gate ?? ((run) => run()))(run, paste);
  const send = (text: string, paste = false) =>
    gated(() => sendNow(text), paste);

  let inputs = 0;
  let orderedUntil = 0;
  // A press or release goes over the ordered channel, and so do the moves around it: a press
  // that has to be sent again must not be overtaken by its own drag.
  const sendButton = (b: number, down: boolean, point: Point) => {
    orderedUntil = performance.now() + ORDERED_AFTER_BUTTON_MS;
    send(message.button(b, down, point, ++inputs));
  };
  const sendMove = (point: Point) => {
    const text = message.pointer(point, ++inputs);
    const alone =
      moves?.readyState === "open" && performance.now() >= orderedUntil;
    if (alone) gated(() => moves!.readyState === "open" && moves!.send(text));
    else send(text);
  };

  // ---- pointer moves: the first of a frame goes at once, the newest of the rest with the next
  // frame; all of them are ordered before clicks ----
  let pendingMove: { x: number; y: number } | undefined;
  let moveScheduled = false;
  const flushMove = () => {
    if (!pendingMove) return;
    const point = pendingMove;
    pendingMove = undefined;
    if ((channel?.bufferedAmount ?? 0) > MAX_BUFFERED) return;
    sendMove(point);
  };
  const queueMove = (point: { x: number; y: number }) => {
    pendingMove = point;
    if (moveScheduled) return;
    flushMove();
    moveScheduled = true;
    const nextFrame = () => {
      moveScheduled = false;
      flushMove();
    };
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(nextFrame);
    else setTimeout(nextFrame, 16);
  };

  const box = () => {
    const r = surface.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const at = (event: MouseEvent, clamp: boolean) =>
    normalise(
      event.clientX,
      event.clientY,
      box(),
      { width: video.videoWidth, height: video.videoHeight },
      clamp,
    );

  // ---- input listeners ----
  const onMouseMove = (event: MouseEvent) => {
    // A touch also comes as a pointer move; only what moves a mouse pointer counts.
    if ((event as PointerEvent).pointerType === "touch") return;
    const point = at(event, true);
    if (point) queueMove(point);
  };
  const onMouseDown = (event: MouseEvent) => {
    event.preventDefault();
    surface.focus({ preventScroll: true });
    if (event.button > 2) return; // back and forward buttons have no Mac meaning
    // A press on a black bar is not a click on the Mac's edge.
    const point = at(event, false);
    if (!point) return;
    flushMove();
    pressedButtons.add(event.button);
    lastPoint = point;
    sendButton(event.button, true, point);
  };
  const onMouseUp = (event: MouseEvent) => {
    // Also heard on the document: a drag may end outside the picture or the window.
    if (!pressedButtons.has(event.button)) return;
    flushMove();
    pressedButtons.delete(event.button);
    const point = at(event, true) ?? lastPoint;
    sendButton(event.button, false, point);
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    if (!at(event, false)) return; // over a bar, not over the Mac
    const d = wheelDelta(event, surface.clientHeight || 800);
    if (d.x === 0 && d.y === 0) return;
    flushMove();
    send(message.wheel(d));
  };
  // The 한/영 key, and Caps Lock on a Mac (its 한/영 key). macOS ignores a Caps Lock that a
  // program presses, so the Mac gets its own shortcut for the previous input source,
  // Control+Space. Browsers on a Mac report Caps Lock as one keydown when the lock turns on
  // and one keyup when it turns off: each of them is a press.
  const switchesInput = (code: string) =>
    code === "Lang1" || (code === "CapsLock" && !deps.swapKeys);
  const switchInput = () => {
    send(message.key("ControlLeft", true));
    send(message.key("Space", true));
    send(message.key("Space", false));
    send(message.key("ControlLeft", false));
  };
  const onKey = (down: boolean) => (event: KeyboardEvent) => {
    const local = keyCode(event);
    event.preventDefault();
    event.stopPropagation();
    if (!local) return;
    if (switchesInput(local)) {
      if (local === "CapsLock" || (down && !event.repeat)) switchInput();
      return;
    }
    let paste = false;
    if (down)
      try {
        paste = deps.onPasteKey?.(event) === true;
      } catch {
        // the paste decision failing must not lose the key
      }
    // Browsers on macOS send no keyup for a key pressed while Command is held, so the Mac
    // would keep that key down. When the Command key (the Meta key here) comes up, every
    // other key still held is let go first, while Command is still down on the Mac.
    // That is the local key, which is never swapped on a Mac client.
    if (!down && /^Meta(Left|Right)$/.test(local))
      for (const held of [...pressedKeys]) {
        if (MODIFIER_CODE.test(held)) continue;
        pressedKeys.delete(held);
        send(message.key(held, false));
      }
    const code = swapCode(local, !!deps.swapKeys);
    if (down) pressedKeys.add(code);
    else pressedKeys.delete(code);
    send(message.key(code, down), paste);
  };
  const onKeyDown = onKey(true);
  const onKeyUp = onKey(false);
  const onContextMenu = (event: Event) => event.preventDefault();
  const onBlur = () => release();

  // Chromium holds `mousemove` back until the next frame; `pointerrawupdate` it sends at once.
  const moveEvent =
    "onpointerrawupdate" in surface ? "pointerrawupdate" : "mousemove";
  surface.addEventListener(moveEvent, onMouseMove as EventListener);
  surface.addEventListener("mousedown", onMouseDown);
  document.addEventListener("mouseup", onMouseUp);
  surface.addEventListener("wheel", onWheel, { passive: false });
  surface.addEventListener("keydown", onKeyDown);
  surface.addEventListener("keyup", onKeyUp);
  surface.addEventListener("contextmenu", onContextMenu);
  surface.addEventListener("blur", onBlur);

  function release(immediately = false) {
    pendingMove = undefined;
    pressedButtons.clear();
    pressedKeys.clear();
    (immediately ? sendNow : send)(message.release());
  }

  // ---- the end of a session ----
  const teardown = () => {
    if (frameTimer !== undefined) clearTimeout(frameTimer);
    frameTimer = undefined;
    if (lostTimer !== undefined) clearTimeout(lostTimer);
    lostTimer = undefined;
    document.removeEventListener("mouseup", onMouseUp);
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.ontrack = null;
      pc.onicegatheringstatechange = null;
      pc.ondatachannel = null;
    }
    moves = undefined;
    if (channel) {
      channel.onclose = null;
      channel.onmessage = null;
      channel.onopen = null;
    }
    try {
      channel?.close();
    } catch {}
    try {
      pc?.close();
    } catch {}
    video.srcObject = null;
  };
  const end = (reason: EndReason) => {
    if (closed || ended) return;
    ended = true;
    // Whatever the page still held down on the Mac is let go while the channel can still
    // carry the message (a channel that is already gone cannot; the agent releases on its
    // own when the channel closes). Not behind the paste barrier: what it still holds is
    // dropped with the channel.
    release(true);
    teardown();
    deps.onEnded(reason);
  };

  const gathered = (connection: RTCPeerConnection) =>
    new Promise<void>((resolve) => {
      if (connection.iceGatheringState === "complete") return resolve();
      const timer = setTimeout(resolve, GATHER_LIMIT_MS);
      connection.onicegatheringstatechange = () => {
        if (connection.iceGatheringState === "complete") {
          clearTimeout(timer);
          resolve();
        }
      };
    });

  const watchFirstFrame = () => {
    const shown = () => {
      if (framed || closed || ended) return;
      framed = true;
      if (frameTimer !== undefined) clearTimeout(frameTimer);
      frameTimer = undefined;
      deps.onFirstFrame();
    };
    if (typeof video.requestVideoFrameCallback === "function")
      video.requestVideoFrameCallback(() => shown());
    else video.addEventListener("playing", shown, { once: true });
    // A session that never shows a picture is over; ICE alone can take half a minute to give up.
    frameTimer = setTimeout(() => {
      if (!framed) end("timeout");
    }, FIRST_FRAME_LIMIT_MS);
  };

  return {
    element: surface,
    video,

    async start() {
      const supported =
        typeof RTCPeerConnection === "function" &&
        typeof RTCRtpReceiver !== "undefined" &&
        typeof RTCRtpReceiver.getCapabilities === "function";
      const codecs = supported
        ? preferredCodecs(RTCRtpReceiver.getCapabilities("video")?.codecs ?? [])
        : [];
      if (!codecs.some((c) => c.mimeType.toLowerCase() === "video/h264")) {
        end("unsupported");
        return;
      }
      const connection = new RTCPeerConnection({ iceServers: [] });
      pc = connection;
      try {
        const transceiver = connection.addTransceiver("video", {
          direction: "recvonly",
        });
        transceiver.setCodecPreferences(codecs);
        // Both are hints that only some browsers know; neither failing matters.
        try {
          (transceiver.receiver as any).jitterBufferTarget = 0;
        } catch {}
        try {
          (transceiver.receiver as any).playoutDelayHint = 0;
        } catch {}
        channel = connection.createDataChannel("input", { ordered: true });
        connection.ondatachannel = (event) => {
          if (event.channel.label === "moves") moves = event.channel;
        };
        channel.onclose = () => end("disconnected");
        channel.onopen = () => {
          try {
            deps.onChannelOpen?.();
          } catch {}
        };
        channel.onmessage = (event) => {
          const m = parseAgentMessage(event.data);
          if (!m) return;
          if (m.type === "replaced") return end("replaced");
          try {
            deps.onAgentMessage?.(m);
          } catch {
            // the page's handler failing must not break the channel
          }
        };
        connection.ontrack = (event) => {
          video.srcObject = event.streams[0] ?? new MediaStream([event.track]);
          void video.play().catch(() => {});
        };
        connection.onconnectionstatechange = () => {
          const state = connection.connectionState;
          if (state === "failed" || state === "closed") end("disconnected");
          else if (state === "disconnected") {
            // The browser may recover by itself; if it has not within the limit, the Mac
            // is gone (or another device replaced us without the notice getting through).
            lostTimer ??= setTimeout(
              () => end("disconnected"),
              DISCONNECTED_LIMIT_MS,
            );
          } else if (lostTimer !== undefined) {
            clearTimeout(lostTimer);
            lostTimer = undefined;
          }
        };
        await connection.setLocalDescription(await connection.createOffer());
        if (closed || ended) return;
        await gathered(connection);
        // The page may have let go while candidates were gathering: an offer posted now
        // would make the agent replace a live session with this stale one.
        if (closed || ended) return;
        const answer = await deps.signal(connection.localDescription!.sdp);
        if (closed || ended) return;
        const sdp = deps.relay
          ? await relayedAnswer(answer.sdp, deps.relay)
          : answer.sdp;
        if (closed || ended) return;
        await connection.setRemoteDescription({ type: "answer", sdp });
        watchFirstFrame();
      } catch (error) {
        if (!closed && !ended) {
          ended = true; // a failed start is reported by the rejection, not by onEnded
          teardown();
        }
        throw error;
      }
    },

    sendSize(width, height) {
      send(message.size(width, height));
    },
    sendText(text) {
      if (!open()) return false;
      for (const piece of splitText(text)) send(message.text(piece));
      return true;
    },
    sendClipboard(text, concealed) {
      if (!open()) return "closed";
      const encoded = message.clipboard(wellFormed(text), concealed);
      if (utf8Length(encoded) > MAX_CLIPBOARD_MESSAGE_BYTES) return "too-large";
      sendNow(encoded);
      return "sent";
    },
    sendWatch(on) {
      sendNow(message.clipboardWatch(on));
    },
    pasteShortcut() {
      send(message.key("MetaLeft", true));
      send(message.key("KeyV", true));
      send(message.key("KeyV", false));
      send(message.key("MetaLeft", false));
    },
    release: () => release(),
    focus() {
      surface.focus({ preventScroll: true });
    },
    close() {
      if (closed) return;
      release(true); // nothing stays pressed on the Mac when the page lets go
      closed = true;
      teardown();
    },

    clickAt(fx, fy) {
      const point = { x: fx, y: fy };
      sendMove(point);
      sendButton(0, true, point);
      sendButton(0, false, point);
    },

    watchFrames(durationMs) {
      return new Promise<FrameReport>((resolve) => {
        const report: FrameReport = {
          frames: 0,
          maxGapMs: 0,
          gapsOver500ms: 0,
          freezeCount: null,
        };
        const started = performance.now();
        let previous = started;
        const freezes = async () => {
          try {
            let count: number | null = null;
            (await pc?.getStats())?.forEach((s: any) => {
              if (s.type === "inbound-rtp" && s.kind === "video")
                count = s.freezeCount ?? null;
            });
            return count;
          } catch {
            return null;
          }
        };
        const base = freezes();
        const tick = (now: number) => {
          const gap = now - previous;
          previous = now;
          report.frames++;
          report.maxGapMs = Math.max(report.maxGapMs, gap);
          if (gap > 500) report.gapsOver500ms++;
          if (now - started >= durationMs) {
            void Promise.all([base, freezes()]).then(([a, b]) => {
              report.freezeCount = a !== null && b !== null ? b - a : null;
              resolve(report);
            });
          } else video.requestVideoFrameCallback(tick);
        };
        video.requestVideoFrameCallback(tick);
      });
    },
  };
}
