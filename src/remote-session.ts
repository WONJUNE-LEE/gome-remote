// What the viewer needs from a session, whichever way the picture arrives: the Mac agent's
// WebRTC video (src/agent.ts) or guacd's RDP and VNC (src/guacamole.ts).
export interface RemoteSession {
  readonly element: HTMLElement;
  // Rejects when the gateway refuses; everything that goes wrong afterwards ends the
  // session through its onEnded.
  start(): Promise<void>;
  sendSize(width: number, height: number): void;
  sendText(text: string): boolean;
  sendClipboard(
    text: string,
    concealed: boolean,
  ): "sent" | "too-large" | "closed";
  sendWatch?(on: boolean): void;
  pasteShortcut(): void;
  release(): void;
  focus(): void;
  close(): void;
}
