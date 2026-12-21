// View rules for the device list, kept free of the DOM so they can be tested directly.
export type TileState =
  "online" | "offline" | "setup" | "permission" | "locked" | "suspect";

// P1 (lock screen pre-test, spec section 3). On 2026-10-16 capture and key input both worked
// on the lock screen, so a locked Mac (tile word 잠김) can be opened from its agent tile and
// unlocked through the agent; the VNC tile stays as the fallback. Its counterpart is
// REFUSE_WHEN_LOCKED in agent/mac/src/status.rs. Set to false (and that to true) to go back.
export const LOCKED_TILE_ENABLED = true;

// Missing credentials win over power state: the owner can fix that whether or not the
// machine is on, while "꺼짐" needs no action. A Mac agent that answers but cannot work
// (permissions, lock screen) says so instead of "켜짐".
export function tileState(target: Target): TileState {
  if (!target.ready) return "setup";
  if (!target.online) return "offline";
  if (target.protocol === "agent") {
    if (target.agent?.issue === "permission") return "permission";
    if (target.agent?.issue === "locked") return "locked";
    if (target.agent?.issue === "suspect") return "suspect";
  }
  return "online";
}
export const stateLabel: Record<TileState, string> = {
  online: "켜짐",
  offline: "꺼짐",
  setup: "설정 필요",
  permission: "권한 필요",
  locked: "잠김",
  // Screen capture answered but produced nothing usable: probably a missing permission, but
  // unproven, so the tile still opens.
  suspect: "권한 필요(의심)",
};
// An agent that does not answer is "오프라인": its program may be stopped while the Mac is on.
export const stateText = (target: Target, state: TileState) =>
  target.protocol === "agent" && state === "offline"
    ? "오프라인"
    : stateLabel[state];
// `lockedEnabled` is P1's switch; a test passes it to exercise both of its values.
export const tileEnabled = (
  target: Target,
  lockedEnabled: boolean = LOCKED_TILE_ENABLED,
) => {
  const state = tileState(target);
  return (
    state === "online" ||
    state === "suspect" ||
    (state === "locked" && lockedEnabled)
  );
};
// The system, then how the app reaches it.
const systemName = { linux: "Linux", mac: "Mac", windows: "Windows" };
export function metaText(target: Target): string {
  if (target.profile === "gnome-remote-login") return "Ubuntu · 원격 로그인";
  const system = systemName[target.platform];
  if (target.protocol === "agent") return `${system} · Gome 에이전트`;
  if (target.protocol === "vnc")
    return target.platform === "mac"
      ? "Mac · 화면 공유(VNC)"
      : `${system} · VNC`;
  return `${system} · 원격 데스크톱(RDP)`;
}
export const connectingText = (name: string) => `${name}에 연결하는 중`;

// One machine of the owner. A Mac that also has its Screen Sharing (VNC) target is one
// device: `vnc` is its other way in, for unlocking it and allowing macOS permissions.
export interface Device {
  target: Target;
  vnc?: Target;
}
export function groupDevices(targets: Target[]): Device[] {
  const vncOf = (agent: Target) =>
    targets.find((t) => t.protocol === "vnc" && t.hostname === agent.hostname);
  const agents = targets.filter((t) => t.protocol === "agent");
  const joined = new Set(agents.map(vncOf));
  return targets
    .filter((t) => !joined.has(t))
    .map((target) => ({
      target,
      vnc: target.protocol === "agent" ? vncOf(target) : undefined,
    }));
}
// What a click on the device opens: its own target, or the Mac's Screen Sharing while its
// agent cannot be used. Undefined when neither can open.
export const openable = ({ target, vnc }: Device): Target | undefined =>
  [target, vnc].find((t) => t && tileEnabled(t));

// The device shown large: the one used last among those that can open. The others keep the
// gateway's order.
export function featuredFirst(
  devices: Device[],
  usedAt: (device: Device) => number,
): Device[] {
  const best = devices
    .filter(openable)
    .reduce<Device | undefined>(
      (a, b) => (a && usedAt(a) >= usedAt(b) ? a : b),
      undefined,
    );
  return best ? [best, ...devices.filter((d) => d !== best)] : devices;
}

export function summaryText(devices: Device[]): string {
  const on = devices.filter((d) =>
    [d.target, d.vnc].some((t) => t?.online),
  ).length;
  if (!on) return "켜져 있는 기기가 없습니다";
  if (devices.length === 1) return "기기가 켜져 있습니다";
  return on === devices.length
    ? `${on}대 모두 켜져 있습니다`
    : `${devices.length}대 중 ${on}대가 켜져 있습니다`;
}

export function lastUsedText(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "방금 사용";
  if (minutes < 60) return `${minutes}분 전 사용`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간 전 사용`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "어제 사용" : `${days}일 전 사용`;
}
