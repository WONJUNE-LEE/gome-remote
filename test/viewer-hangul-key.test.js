import test from "node:test";
import assert from "node:assert/strict";
import { viewer } from "./helpers/viewer-harness.js";

const base = { persistent: true, online: true, ready: true };
const linuxRdp = {
  ...base,
  id: "linux",
  name: "Linux",
  platform: "linux",
  protocol: "rdp",
};
const macVnc = {
  ...base,
  id: "mac-vnc",
  name: "Mac (VNC)",
  platform: "mac",
  protocol: "vnc",
};

const CAPS_LOCK = 0xffe5;
const HANGUL = 0xff31;
const RIGHT_ALT = 0xffea;

async function session(target, options = {}) {
  const v = await viewer({ appMode: true, targets: [target], ...options });
  v.tiles()[0].click();
  await v.settle();
  const client = v.clients.at(-1);
  client.onstatechange(3);
  await v.settle();
  return { v, client, surface: v.keyboards.at(-1).element };
}
// The DOM event and the keysym the (fake) Guacamole keyboard reads from it.
const key = (surface, type, keysym, code, name) =>
  surface.dispatchEvent({ type, keysym, code, key: name, preventDefault() {} });
const keys = (client) =>
  client.log
    .filter((e) => e[0] === "key")
    .map((e) => `${e[1] ? "down" : "up"}:${e[2].toString(16)}`);
const tap = (keysym) => [
  `down:${keysym.toString(16)}`,
  `up:${keysym.toString(16)}`,
];

test("a Mac's Caps Lock reaches Ubuntu as one Right Alt press per event, never as Caps Lock", async () => {
  const { v, client, surface } = await session(linuxRdp);
  // Chromium on a Mac: keydown when the lock turns on, keyup when it turns off.
  key(surface, "keydown", CAPS_LOCK, "CapsLock", "CapsLock");
  await v.settle();
  assert.deepEqual(keys(client), tap(RIGHT_ALT));
  key(surface, "keyup", CAPS_LOCK, "CapsLock", "CapsLock");
  await v.settle();
  assert.deepEqual(keys(client), [...tap(RIGHT_ALT), ...tap(RIGHT_ALT)]);
});

test("a Mac's Caps Lock stays Caps Lock on a Mac target", async () => {
  const { v, client, surface } = await session(macVnc);
  key(surface, "keydown", CAPS_LOCK, "CapsLock", "CapsLock");
  key(surface, "keyup", CAPS_LOCK, "CapsLock", "CapsLock");
  await v.settle();
  assert.deepEqual(keys(client), tap(CAPS_LOCK));
});

test("a Windows Caps Lock stays Caps Lock on Ubuntu, and the Hangul key becomes Right Alt", async () => {
  const { v, client, surface } = await session(linuxRdp, {
    clientPlatform: "Win32",
  });
  key(surface, "keydown", CAPS_LOCK, "CapsLock", "CapsLock");
  key(surface, "keyup", CAPS_LOCK, "CapsLock", "CapsLock");
  key(surface, "keydown", HANGUL, "Lang1", "HangulMode");
  key(surface, "keyup", HANGUL, "Lang1", "HangulMode");
  await v.settle();
  assert.deepEqual(keys(client), [...tap(CAPS_LOCK), ...tap(RIGHT_ALT)]);
});
