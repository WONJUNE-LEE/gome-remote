import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.js";
import { viewer } from "./helpers/viewer-harness.js";

const { createFilePaste, PASTE_AGAIN, SHOW_AFTER_MS, KEYS_UP_MS } =
  await loadTs("file-paste.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const FILES = { id: "f1", count: 2 };

function rig() {
  const log = [];
  const sends = [];
  const timers = [];
  const paste = createFilePaste({
    send: (target, files, again) =>
      new Promise((resolve) => sends.push({ target, files, again, resolve })),
    cancel: () => log.push("cancel"),
    progress: (...args) => log.push(["progress", ...args]),
    notify: (text) => log.push(["notice", text]),
    setTimeout: (callback, ms) => timers.push({ callback, ms }),
  });
  const into = {
    target: "linux",
    done: (sent) => log.push(sent ? "sent" : "not sent"),
    paste: () => log.push("paste"),
  };
  return {
    paste,
    log,
    sends,
    start: (files = FILES, again = false) =>
      void paste.start(files, again, into),
    fire(ms) {
      for (const timer of timers.splice(0))
        if (timer.ms === ms) timer.callback();
        else timers.push(timer);
    },
    async finish(result = { ok: true }) {
      sends.at(-1).resolve(result);
      await tick();
    },
  };
}
const press = (r, code) => r.paste.keydown({ code, repeat: false });
const plain = (value) => JSON.parse(JSON.stringify(value));

test("the paste keys are pressed once the files are there and the keys here are up", async () => {
  const r = rig();
  press(r, "ControlLeft");
  press(r, "KeyV");
  r.start();
  assert.deepEqual(plain(r.sends.map((s) => [s.target, s.files, s.again])), [
    ["linux", "f1", false],
  ]);
  await r.finish();
  assert.deepEqual(r.log, [], "Control and V are still held");
  r.paste.keyup({ code: "KeyV" });
  r.paste.keyup({ code: "ControlLeft" });
  await tick();
  assert.deepEqual(plain(r.log), [["progress"], "sent", "paste"]);
});

test("a keyup that never comes holds the paste back for a moment only", async () => {
  const r = rig();
  press(r, "KeyV");
  r.start();
  await r.finish();
  r.fire(KEYS_UP_MS);
  await tick();
  assert.equal(r.log.at(-1), "paste");
});

test("a key or click meanwhile leaves the paste to the person; the paste keys again do not", async () => {
  for (const meanwhile of [
    (r) => press(r, "KeyA"),
    (r) => r.paste.pointerdown(),
  ]) {
    const r = rig();
    r.start();
    meanwhile(r);
    await r.finish();
    assert.deepEqual(r.log.slice(-2), ["sent", ["notice", PASTE_AGAIN]]);
  }
  const r = rig();
  r.start();
  r.paste.pointerdown();
  press(r, "KeyV");
  r.start();
  r.paste.keyup({ code: "KeyV" });
  await r.finish();
  assert.equal(r.sends.length, 1, "the same files are not sent twice");
  assert.equal(r.log.at(-1), "paste");
});

test("progress shows only for a paste that takes a while, and goes at its end", async () => {
  const r = rig();
  r.start();
  r.paste.progress(1, 4);
  assert.deepEqual(r.log, []);
  r.fire(SHOW_AFTER_MS);
  r.paste.progress(1, 4);
  await r.finish({ ok: false, error: "공간 부족" });
  assert.deepEqual(plain(r.log), [
    ["progress", "파일 2개 보내는 중", 0],
    ["progress", null, 0.25],
    ["progress"],
    "not sent",
    ["notice", "공간 부족"],
  ]);
});

test("a cancelled paste presses nothing, whatever the app answers later", async () => {
  const r = rig();
  r.start();
  r.paste.cancel();
  await r.finish();
  assert.deepEqual(plain(r.log), [["progress"], "cancel", "not sent"]);
  r.paste.cancel();
  assert.equal(r.log.length, 3, "nothing left to cancel");
});

// The page as a whole, with the app's bridge.
const linux = {
  id: "linux",
  name: "Linux",
  platform: "linux",
  protocol: "rdp",
  persistent: true,
  online: true,
  ready: true,
  files: true,
};
const CTRL = 0xffe3;
const V = 0x76;

test("Ctrl+V with files copied sends the files first and pastes after them", async () => {
  const sends = [];
  const v = await viewer({
    appMode: true,
    targets: [linux],
    bridge: {
      bridgeVersion: 8,
      readClipboard: async () => ({
        ok: true,
        text: "",
        concealed: false,
        files: { id: "f1", count: 1 },
      }),
      sendFiles: (...args) =>
        new Promise((resolve) => sends.push({ args, resolve })),
      cancelFiles: async () => {},
      onFileProgress: () => () => {},
    },
  });
  v.tiles()[0].click();
  await v.settle();
  const client = v.clients.at(-1);
  client.onstatechange(3);
  await v.settle();
  const surface = v.keyboards.at(-1).element;
  const key = (type, code, keysym) => {
    const event = { type, code, keysym, key: code, ctrlKey: true };
    v.windowEvent(type, { ...event, repeat: false });
    surface.dispatchEvent({
      ...event,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault() {},
    });
  };
  const chord = async () => {
    key("keydown", "ControlLeft", CTRL);
    key("keydown", "KeyV", V);
    await v.settle();
    key("keyup", "KeyV", V);
    key("keyup", "ControlLeft", CTRL);
    await v.settle();
  };
  const sent = () =>
    client.log
      .filter(([kind]) => kind !== "mouse")
      .map(([kind, down, keysym]) =>
        kind === "key"
          ? `${down ? "+" : "-"}${keysym === V ? "v" : "ctrl"}`
          : kind,
      )
      .join(" ");
  await chord();
  assert.deepEqual(plain(sends.map((s) => s.args)), [["linux", "f1", false]]);
  assert.equal(sent(), "+ctrl -v -ctrl", "the V itself waits for the files");
  sends[0].resolve({ ok: true });
  await v.settle();
  assert.equal(sent(), "+ctrl -v -ctrl +ctrl +v -v -ctrl");
  // The same once more: the app knows whether the files have changed since.
  client.log.length = 0;
  await chord();
  assert.deepEqual(plain(sends[1].args), ["linux", "f1", true]);
  sends[1].resolve({ ok: true });
  await v.settle();
  assert.equal(sent(), "+ctrl -v -ctrl +ctrl +v -v -ctrl");
  // Guacamole can press a Control it had missed in the event of the V: only the V waits.
  client.log.length = 0;
  const guacamole = v.keyboards.at(-1);
  const down = {
    type: "keydown",
    code: "KeyV",
    key: "v",
    ctrlKey: true,
    preventDefault() {},
  };
  surface.dispatchEvent(down);
  guacamole.onkeydown(CTRL);
  guacamole.onkeydown(V);
  await v.settle();
  assert.equal(sent(), "+ctrl");
  // The V it repeats by itself while the files are on their way is dropped as well.
  guacamole.onkeyup(V);
  guacamole.onkeydown(V);
  assert.equal(sent(), "+ctrl -v");
  // Typing goes on meanwhile, the letter v too.
  surface.dispatchEvent({ ...down, ctrlKey: false, keysym: V });
  await v.settle();
  assert.equal(sent(), "+ctrl -v +v");
  sends[2].resolve({ ok: false });
  await v.settle();
  surface.dispatchEvent(down);
  await v.settle();
  assert.equal(sends.length, 4, "a paste that failed can be tried again");
});

test("a computer that takes no files pastes what it has itself", async () => {
  const v = await viewer({
    appMode: true,
    targets: [{ ...linux, files: undefined }],
    bridge: {
      bridgeVersion: 8,
      readClipboard: async () => ({
        ok: true,
        text: "",
        concealed: false,
        files: { id: "f1", count: 1 },
      }),
      sendFiles: async () => assert.fail("nothing to send"),
    },
  });
  v.tiles()[0].click();
  await v.settle();
  const client = v.clients.at(-1);
  client.onstatechange(3);
  await v.settle();
  const down = { type: "keydown", code: "KeyV", key: "v", ctrlKey: true };
  const surface = v.keyboards.at(-1).element;
  surface.dispatchEvent({ ...down, keysym: V, preventDefault() {} });
  await v.settle();
  assert.deepEqual(plain(client.log), [["key", 1, V]]);
});
