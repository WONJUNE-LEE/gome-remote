import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load-ts.js";
import { viewer } from "./helpers/viewer-harness.js";

// The list of last pictures, the switcher and the parts of the page that only the desktop
// app uses.
const tiles = await loadTs("tiles.ts");
const plain = (value) => JSON.parse(JSON.stringify(value));
const none = { issue: "none", display: "ok", lastCaptureAt: null };
const server = {
  id: "server",
  name: "server",
  platform: "linux",
  protocol: "rdp",
  profile: "gnome-remote-login",
  hostname: "127.0.0.1",
  persistent: true,
  online: true,
  ready: true,
};
const box = {
  ...server,
  id: "box",
  name: "box",
  profile: undefined,
  hostname: "100.64.0.10",
};
const mac = {
  id: "mac",
  name: "Mac",
  platform: "mac",
  protocol: "agent",
  hostname: "100.64.0.20",
  persistent: false,
  online: true,
  ready: true,
  agent: none,
};
const macVnc = {
  ...mac,
  id: "mac-vnc",
  name: "Mac (VNC)",
  protocol: "vnc",
  agent: undefined,
};
const noPermission = { ...mac, agent: { ...none, issue: "permission" } };
const all = [server, box, mac, macVnc];
const picture = (at, image = "data:image/jpeg;base64,AAAA") =>
  JSON.stringify({ at, image });
const names = (v) =>
  v.rows().map((row) => row.querySelector(".device-name").textContent);

test("a Mac and its Screen Sharing are one device; a VNC target of another computer stays its own", () => {
  const other = { ...macVnc, id: "old-mac", hostname: "100.64.0.99" };
  assert.deepEqual(
    plain(tiles.groupDevices([...all, other])).map((d) => [
      d.target.id,
      d.vnc?.id,
    ]),
    [
      ["server", undefined],
      ["box", undefined],
      ["mac", "mac-vnc"],
      ["old-mac", undefined],
    ],
  );
});

test("a device opens its own target, or Screen Sharing while the agent cannot be used", () => {
  const opens = (target, vnc) => tiles.openable({ target, vnc })?.id;
  assert.equal(opens(mac, macVnc), "mac");
  assert.equal(opens(noPermission, macVnc), "mac-vnc");
  assert.equal(opens(noPermission, { ...macVnc, online: false }), undefined);
  assert.equal(opens({ ...server, online: false }), undefined);
});

test("the heading counts machines, and the last use is told in words", () => {
  const off = { ...server, online: false };
  const text = (...targets) => tiles.summaryText(tiles.groupDevices(targets));
  assert.equal(text(...all), "3대 모두 켜져 있습니다");
  assert.equal(text(off, box, mac, macVnc), "3대 중 2대가 켜져 있습니다");
  assert.equal(text(off), "켜져 있는 기기가 없습니다");
  const ago = (minutes) => tiles.lastUsedText(0, minutes * 60_000);
  assert.deepEqual([0, 12, 60 * 5, 60 * 30, 60 * 24 * 3].map(ago), [
    "방금 사용",
    "12분 전 사용",
    "5시간 전 사용",
    "어제 사용",
    "3일 전 사용",
  ]);
});

test("the device used last comes first with its picture; one that is off never does", async () => {
  const stored = {
    "gome-remote:screen:box": picture(2000),
    "gome-remote:screen:mac": picture(3000),
    "gome-remote:screen:gone": picture(1),
  };
  const v = await viewer({ targets: all, stored });
  assert.deepEqual(names(v), ["Mac", "server", "box"]);
  const row = v.rows()[0];
  assert.equal(
    row.querySelector(".screen-image").src,
    "data:image/jpeg;base64,AAAA",
  );
  assert.equal(row.querySelector(".device-action").textContent, "이어서 연결");
  assert.ok(v.rows()[1].querySelector(".screen-empty"), "no picture yet");
  assert.equal("gome-remote:screen:gone" in v.localStorage, false);

  const off = await viewer({
    targets: [server, box, { ...mac, online: false, agent: undefined }],
    stored,
  });
  assert.deepEqual(names(off), ["box", "server", "Mac"]);
  assert.equal(off.tiles()[2].disabled, true);
});

test("a Mac without its permissions offers Screen Sharing in place of the dead click", async () => {
  const v = await viewer({ appMode: true, targets: [noPermission, macVnc] });
  const row = v.rows()[0];
  assert.equal(row.querySelector(".device-note").textContent, "권한 필요");
  assert.equal(v.tiles()[0].disabled, true);
  const action = row.querySelector(".device-action");
  assert.equal(action.textContent, "화면 공유로 열기");
  action.onclick();
  await v.settle();
  assert.equal(v.clients.length, 1);
  assert.equal(plain(v.sessionRequests())[0].targetId, "mac-vnc");
});

test("a device without its login leads to its settings", async () => {
  const v = await viewer({ targets: [{ ...box, ready: false }] });
  v.rows()[0].querySelector(".device-action").onclick();
  assert.equal(v.el("device").hidden, false);
  assert.equal(v.el("credential-title").textContent, "원격 로그인 계정");
});

const listAnswer = (targets) => ({
  status: 200,
  ok: true,
  json: async () => plain({ targets }),
});
const shownScreen = (v) =>
  ["home", "state", "session"].find((n) => !v.el(n).hidden);

test("the devices of the last visit are on screen, and open, before the gateway has answered", async () => {
  let answer;
  const v = await viewer({
    stored: { "gome-remote:targets": JSON.stringify([server, mac]) },
    fetchHandler: (path, init, ok) =>
      path === "/api/targets"
        ? new Promise((resolve) => (answer = resolve))
        : ok(path, init),
  });
  assert.equal(shownScreen(v), "home");
  assert.deepEqual(names(v), ["server", "Mac"]);
  assert.equal(v.el("home-title").textContent, "기기를 확인하는 중");
  answer(listAnswer([{ ...server, online: false }, mac]));
  await v.settle();
  assert.equal(v.el("home-title").textContent, "2대 중 1대가 켜져 있습니다");
  assert.equal(
    JSON.parse(v.localStorage["gome-remote:targets"])[0].online,
    false,
  );
  v.tiles()[0].click();
  await v.settle();
  assert.equal(v.agentRequests().length, 1);
});

test("a refused login forgets the devices of the last visit", async () => {
  const v = await viewer({
    stored: { "gome-remote:targets": JSON.stringify([server]) },
    fetchHandler: async () => ({
      status: 403,
      ok: false,
      json: async () => ({ code: "login", error: "x" }),
    }),
  });
  assert.equal(shownScreen(v), "state");
  assert.equal("gome-remote:targets" in v.localStorage, false);
  v.advance(60_000);
  await v.settle();
  assert.equal(v.gets(), 1, "nothing is asked until the account changes");
});

test("after a sleep the list waits for the network, and a longer outage ends by itself", async () => {
  let down = false;
  const v = await viewer({
    fetchHandler: async () => {
      if (down) throw new TypeError("fetch failed");
      return listAnswer(all);
    },
  });
  const next = async () => {
    v.advance(3000);
    await v.settle();
  };
  down = true;
  v.windowEvent("focus");
  await v.settle();
  assert.equal(shownScreen(v), "home", "one failure is not told");
  down = false;
  await next();
  assert.equal(shownScreen(v), "home");
  assert.equal(v.gets(), 3);
  down = true;
  v.windowEvent("focus");
  await v.settle();
  await next();
  assert.equal(shownScreen(v), "home");
  await next();
  assert.equal(shownScreen(v), "state");
  await next();
  assert.equal(shownScreen(v), "state");
  down = false;
  await next();
  assert.equal(shownScreen(v), "home");
  assert.equal(v.rows().length, 3);
  const asked = v.gets();
  v.advance(60_000);
  await v.settle();
  assert.equal(v.gets(), asked, "a list that was read is not asked for again");
});

test("the switcher asks for the states again; a failure leaves the session alone", async () => {
  let targets = [server, { ...mac, online: false, agent: undefined }];
  let down = false;
  const v = await viewer({
    appMode: true,
    fetchHandler: async (path, init, ok) => {
      if (path !== "/api/targets") return ok(path, init);
      if (down) throw new TypeError("fetch failed");
      return listAnswer(targets);
    },
  });
  v.tiles()[0].click();
  await v.settle();
  v.clients[0].onstatechange(3);
  targets = [server, mac];
  v.el("switch-button").click();
  assert.equal(v.el("switcher").children[1].disabled, true);
  await v.settle();
  assert.equal(v.el("switcher").children[1].disabled, false);
  v.el("switch-button").click();
  down = true;
  for (let i = 0; i < 4; i++) {
    v.el("switch-button").click();
    await v.settle();
    v.advance(3000);
  }
  assert.equal(shownScreen(v), "session");
  assert.equal(v.clients[0].disconnected, 0);
});

test("a silent refresh keeps the buttons on screen working, and shows a change", async () => {
  let targets = all;
  const v = await viewer({
    fetchHandler: async () => ({
      status: 200,
      ok: true,
      json: async () => plain({ targets }),
    }),
  });
  const before = v.rows()[0];
  v.windowEvent("focus");
  await v.settle();
  assert.equal(v.gets(), 2);
  assert.equal(v.rows()[0], before, "nothing changed: the same buttons");
  targets = [{ ...server, online: false }, box, mac, macVnc];
  v.windowEvent("focus");
  await v.settle();
  assert.equal(v.el("home-title").textContent, "3대 중 2대가 켜져 있습니다");
});

test("the switcher goes straight to another device: the first session ends, its use is kept, one new connection starts", async () => {
  const v = await viewer({ appMode: true, targets: all });
  v.tiles()[0].click();
  await v.settle();
  v.clients[0].onstatechange(3);
  v.el("switch-button").click();
  assert.equal(v.el("switcher").hidden, false);
  const items = v.el("switcher").children;
  assert.deepEqual(
    items.map((item) => item.querySelector(".switch-name").textContent),
    ["server", "box", "Mac"],
  );
  assert.equal(items[0].querySelector(".help").textContent, "지금 보는 화면");
  items[2].onclick();
  await v.settle();
  assert.equal(v.el("switcher").hidden, true);
  assert.equal(v.clients[0].disconnected, 1);
  assert.equal(v.agents.length, 1);
  assert.equal(v.posts(), 1);
  assert.equal(v.el("session-title").textContent, "Mac");
  assert.ok(JSON.parse(v.localStorage["gome-remote:screen:server"]).at > 0);
  assert.equal("gome-remote:screen:mac" in v.localStorage, false);
});

test("the device on screen in the switcher only closes it", async () => {
  const v = await viewer({ appMode: true, targets: all });
  v.tiles()[0].click();
  await v.settle();
  v.clients[0].onstatechange(3);
  v.el("switch-button").click();
  v.el("switcher").children[0].onclick();
  await v.settle();
  assert.equal(v.el("switcher").hidden, true);
  assert.equal(v.clients.length, 1);
  assert.equal(v.clients[0].disconnected, 0);
});

test("the last picture stands behind the card while connecting and goes with it", async () => {
  const v = await viewer({
    appMode: true,
    targets: [server],
    stored: { "gome-remote:screen:server": picture(1000) },
  });
  v.tiles()[0].click();
  await v.settle();
  assert.equal(v.el("backdrop").hidden, false);
  v.clients[0].onstatechange(3);
  assert.equal(v.el("backdrop").hidden, true);
  assert.equal(v.el("overlay").hidden, true);
});

// ---- in the desktop app ----

const windowsApp = (over = {}) => {
  const calls = { window: [], capture: [] };
  let captured;
  return {
    calls,
    key: (event) => captured(event),
    options: {
      appMode: true,
      clientPlatform: "Win32",
      bridge: {
        titleBar: "buttons",
        windowControl: async (action) => void calls.window.push(action),
        onMaximizedChange: (callback) => {
          callback(false);
          return () => {};
        },
        keyCaptureSupported: true,
        keyCapture: async (on) => {
          calls.capture.push(on);
          return true;
        },
        onCapturedKey: (callback) => {
          captured = callback;
          return () => {};
        },
        ...over,
      },
    },
  };
};
const down = (over) => ({
  type: "mousedown",
  button: 0,
  detail: 1,
  target: { closest: () => null },
  ...over,
});

test("the page is the window's title bar: its buttons, dragging and the double click", async () => {
  const app = windowsApp();
  const v = await viewer({ ...app.options, targets: [server] });
  assert.equal(v.el("caption").hidden, false);
  v.el("window-minimize").click();
  v.el("window-maximize").click();
  v.el("window-close").click();
  const bar = v.el("topbar");
  bar.dispatchEvent(down());
  bar.dispatchEvent(down({ detail: 2 }));
  bar.dispatchEvent(down({ button: 2 }));
  bar.dispatchEvent(down({ target: { closest: () => bar } }));
  assert.deepEqual(app.calls.window, [
    "minimize",
    "toggle-maximize",
    "close",
    "drag",
    "toggle-maximize",
  ]);
  const inset = await viewer({
    ...windowsApp({ titleBar: "inset", keyCaptureSupported: false }).options,
    targets: [server],
  });
  assert.equal(inset.el("caption").hidden, true, "the Mac has its own buttons");
  assert.equal(inset.body.classes.has("title-inset"), true);
});

test("the system's keys are captured while a session is connected and focused, and reach the remote like any key", async () => {
  const app = windowsApp();
  const v = await viewer({ ...app.options, targets: [server] });
  v.tiles()[0].click();
  await v.settle();
  assert.deepEqual(app.calls.capture, []);
  v.clients[0].onstatechange(3);
  assert.deepEqual(app.calls.capture, [true]);
  const seen = [];
  const surface = v.el("display").children[0];
  surface.addEventListener("keydown", (e) => seen.push([e.type, e.code]));
  app.key({ type: "keydown", code: "MetaLeft", key: "Meta", metaKey: true });
  assert.deepEqual(seen, [["keydown", "MetaLeft"]]);
  v.setWindowFocus(false);
  assert.deepEqual(app.calls.capture, [true, false]);
  v.setWindowFocus(true);
  v.el("disconnect").click();
  await v.settle();
  assert.deepEqual(app.calls.capture, [true, false, true, false]);
  app.key({ type: "keydown", code: "MetaLeft" });
  assert.equal(seen.length, 1, "nothing goes to a session that has ended");
});

test("holding Escape gives the keys back until a click; a tap stays a remote key", async () => {
  const app = windowsApp();
  const v = await viewer({ ...app.options, targets: [server] });
  v.tiles()[0].click();
  await v.settle();
  v.clients[0].onstatechange(3);
  await v.settle();
  const display = v.el("display");
  const escape = (type) => display.dispatchEvent({ type, code: "Escape" });
  escape("keydown");
  v.advance(500);
  escape("keyup");
  v.advance(3000);
  assert.deepEqual(app.calls.capture, [true]);
  escape("keydown");
  v.advance(700);
  escape("keydown"); // the key repeats while it is held
  v.advance(800);
  assert.deepEqual(app.calls.capture, [true, false]);
  assert.match(v.el("notice").textContent, /돌아왔습니다/);
  display.dispatchEvent({ type: "mousedown" });
  assert.deepEqual(app.calls.capture, [true, false, true]);
});
