import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentClient } from "../server/agent-client.js";
import { validateConfig } from "../server/config.js";
import { createGateway, FILES_MESSAGES } from "../server/gateway.js";
import { createLinuxFiles } from "../server/linux-files.js";
import { listenOnSocket } from "../server/listen.js";

// Pasting files through the gateway: to a fake Mac agent, and to the real Linux program
// (its last step needs a GNOME desktop, so a small stand-in answers that one).
const posix = process.platform !== "win32";
const LOGIN = "owner@example.com";
const ORIGIN = "http://127.0.0.1:38989";
const TOKEN = "T".repeat(43);
const BATCH = "0123456789abcdef".repeat(2);
const PROGRAM = fileURLToPath(
  new URL("../agent/linux/gome-remote-files", import.meta.url),
);
const linux = (filesCommand) => ({
  id: "linux",
  name: "Linux",
  protocol: "rdp",
  platform: "linux",
  hostname: "100.64.0.10",
  port: 3389,
  ...(filesCommand ? { filesCommand } : {}),
});
const mac = {
  id: "mac",
  name: "Mac",
  protocol: "agent",
  platform: "mac",
  hostname: "100.64.0.20",
};
const frame = (head, data = "") =>
  Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), Buffer.from(data)]);

async function fixture(t, { target, agentStatus = 200, idleMs, stepMs }) {
  const seen = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push([
      `${req.method} ${req.url}`,
      req.headers.authorization,
      Buffer.concat(chunks).toString(),
    ]);
    res.writeHead(agentStatus, { "Content-Type": "application/json" });
    res.end("{}");
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const dir = await mkdtemp(join(tmpdir(), "gr-files-"));
  const socketPath = join(dir, "g.sock");
  const log = () => {};
  const gateway = createGateway(
    validateConfig({
      socketPath,
      publicOrigin: ORIGIN,
      allowedLogins: [LOGIN],
      credentialsFile: join(dir, "credentials.json"),
      targets: [target],
    }),
    {
      credentials: { lookup: async () => ({ agentToken: TOKEN }) },
      agent: createAgentClient({
        address: () => ({ host: "127.0.0.1", port: fake.address().port }),
        log,
      }),
      linuxFiles: createLinuxFiles({ log, idleMs, stepMs }),
      log,
    },
  );
  await listenOnSocket(gateway.server, socketPath);
  t.after(async () => {
    await gateway.close();
    fake.close();
    await rm(dir, { recursive: true, force: true });
  });
  const call = (method, body, { origin = ORIGIN, batch = BATCH } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method,
          path: `/api/targets/${target.id}/files/${batch}`,
          headers: {
            "Tailscale-User-Login": LOGIN,
            "Content-Length": body?.length ?? 0,
            ...(origin ? { Origin: origin } : {}),
          },
        },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const text = Buffer.concat(chunks).toString();
          resolve([res.statusCode, text ? JSON.parse(text).error : ""]);
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  return { call, seen, dir };
}

test(
  "a Mac gets the frames as they are, with the token",
  { skip: !posix },
  async (t) => {
    const f = await fixture(t, { target: mac });
    const body = frame({ path: ["a.txt"], offset: 0 }, "가나\n다");
    assert.deepEqual(await f.call("PUT", body), [204, ""]);
    assert.deepEqual(await f.call("POST"), [204, ""]);
    assert.deepEqual(await f.call("DELETE"), [204, ""]);
    const path = `/v1/files/${BATCH}`;
    assert.deepEqual(f.seen, [
      [`PUT ${path}`, `Bearer ${TOKEN}`, body.toString()],
      [`POST ${path}`, `Bearer ${TOKEN}`, ""],
      [`DELETE ${path}`, `Bearer ${TOKEN}`, ""],
    ]);
    // Another site's page, a name that is no batch, and a frame that is too long stop here.
    assert.equal(
      (await f.call("PUT", body, { origin: "https://evil.example" }))[0],
      403,
    );
    assert.equal((await f.call("PUT", body, { origin: "" }))[0], 403);
    assert.equal((await f.call("PUT", body, { batch: "x" }))[0], 404);
    assert.equal((await f.call("PUT", Buffer.alloc(3 << 20)))[0], 413);
    assert.equal(f.seen.length, 3);
  },
);

test(
  "the page is told why a Mac took no files",
  { skip: !posix },
  async (t) => {
    for (const [agentStatus, problem] of [
      [404, "outdated"],
      [507, "space"],
      [500, "failed"],
    ]) {
      const f = await fixture(t, { target: mac, agentStatus });
      assert.deepEqual(await f.call("PUT", frame({})), [
        409,
        FILES_MESSAGES[problem],
      ]);
    }
  },
);

test(
  "a Linux desktop without filesCommand takes no files",
  { skip: !posix },
  async (t) => {
    const f = await fixture(t, { target: linux() });
    assert.deepEqual(await f.call("PUT", frame({})), [
      409,
      FILES_MESSAGES.unsupported,
    ]);
  },
);

test(
  "the Linux program builds the batch and removes one that is given up",
  { skip: !posix },
  async (t) => {
    const cache = await mkdtemp(join(tmpdir(), "gr-cache-"));
    t.after(() => rm(cache, { recursive: true, force: true }));
    const env = ["/usr/bin/env", `XDG_CACHE_HOME=${cache}`];
    const f = await fixture(t, { target: linux([...env, "python3", PROGRAM]) });
    const root = join(cache, "gome-remote/files");
    const until = async (done) => {
      for (let i = 0; i < 100 && !(await done()); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(await done());
    };
    const mtime = 1_700_000_000;
    for (const [head, data] of [
      [{ path: ["보고서 1.txt"], offset: 0, mtime }, "one\n"],
      [{ path: ["보고서 1.txt"], offset: 4, mtime }, "two"],
      [{ path: ["폴더", "빈 파일"], offset: 0 }, ""],
      [{ path: ["폴더", "빈 폴더"], dir: true }, ""],
    ])
      assert.deepEqual(await f.call("PUT", frame(head, data)), [204, ""]);
    const [batch] = await readdir(root);
    const file = join(root, batch, "보고서 1.txt");
    assert.equal(await readFile(file, "utf8"), "one\ntwo");
    assert.equal((await stat(file)).mtimeMs, mtime * 1000);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(join(root, batch, "폴더"))).sort(), [
      "빈 파일",
      "빈 폴더",
    ]);
    for (const head of [
      { path: [".."], offset: 0 },
      { path: ["a/b"], offset: 0 },
      { path: ["/etc"], offset: 0 },
      { path: [], offset: 0 },
      { path: ["보고서 1.txt"], offset: 0 },
      { path: ["보고서 1.txt"], offset: 99 },
    ])
      assert.deepEqual(await f.call("PUT", frame(head, "x")), [
        409,
        FILES_MESSAGES.failed,
      ]);
    assert.equal(await readFile(file, "utf8"), "one\ntwo");
    assert.deepEqual(await f.call("DELETE"), [204, ""]);
    await until(async () => (await readdir(root)).length === 0);
  },
);

test(
  "the paste ends with the files on the clipboard; a silent one is given up",
  { skip: !posix },
  async (t) => {
    // Answers like the program, and says at the end of its input whether it was pasted.
    const standIn = `
    let pasted = false, rest = Buffer.alloc(0), need = 0;
    process.stdin.on("data", (d) => {
      rest = Buffer.concat([rest, d]);
      for (;;) {
        if (need) { if (rest.length < need) return; rest = rest.subarray(need); need = 0; console.log('{"ok":true}'); }
        const end = rest.indexOf(10);
        if (end < 0) return;
        const head = JSON.parse(rest.subarray(0, end)); rest = rest.subarray(end + 1);
        if (head.op === "put") need = head.size; else { pasted = true; console.log('{"ok":true}'); }
      }
    });
    process.stdin.on("end", () => require("fs").writeFileSync(process.env.OUT, String(pasted)));`;
    const out = join(await mkdtemp(join(tmpdir(), "gr-out-")), "out");
    const f = await fixture(t, {
      target: linux([
        "/usr/bin/env",
        `OUT=${out}`,
        process.execPath,
        "-e",
        standIn,
      ]),
      idleMs: 200,
    });
    assert.deepEqual(
      await f.call("POST"),
      [409, FILES_MESSAGES.failed],
      "nothing was sent",
    );
    assert.deepEqual(
      await f.call(
        "PUT",
        frame({ path: ["a"], offset: 0 }, "x".repeat(100_000)),
      ),
      [204, ""],
    );
    assert.deepEqual(await f.call("POST"), [204, ""]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await assert.rejects(readFile(out), "it lives on after the paste");
    assert.deepEqual(
      await f.call("PUT", frame({ path: ["a"], offset: 0 }, "x")),
      [204, ""],
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(
      await readFile(out, "utf8"),
      "false",
      "the second one was given up",
    );
  },
);

test(
  "a Linux program that cannot start is an unreachable computer",
  { skip: !posix },
  async (t) => {
    for (const command of [["/nonexistent/program"], ["/bin/false"]]) {
      const f = await fixture(t, { target: linux(command) });
      assert.deepEqual(await f.call("PUT", frame({})), [
        409,
        FILES_MESSAGES.unavailable,
      ]);
    }
  },
);

test(
  "a Linux program that ends or hangs in the middle fails the rest of its batch",
  { skip: !posix },
  async (t) => {
    // Takes one frame, then ends; the second kind answers nothing at all.
    const once = `process.stdin.once("data", () => { console.log('{"ok":true}'); process.exit(); })`;
    const f = await fixture(t, {
      target: linux([process.execPath, "-e", once]),
    });
    const small = frame({ path: ["a"], offset: 0 }, "x");
    assert.deepEqual(await f.call("PUT", small), [204, ""]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const gone = [409, FILES_MESSAGES.unavailable];
    assert.deepEqual(await f.call("PUT", small), gone);
    assert.deepEqual(await f.call("POST"), gone);
    assert.deepEqual(await f.call("DELETE"), [204, ""]);
    const hung = await fixture(t, {
      target: linux(["/bin/sleep", "60"]),
      stepMs: 100,
    });
    assert.deepEqual(await hung.call("PUT", small), gone);
  },
);

test("filesCommand is a program and its arguments, on a Linux target only", () => {
  const config = (target) =>
    validateConfig({
      socketPath: "/tmp/gr/g.sock",
      publicOrigin: ORIGIN,
      allowedLogins: [LOGIN],
      credentialsFile: "/tmp/gr/c.json",
      targets: [target],
    });
  assert.deepEqual(config(linux(["ssh", "box"])).targets[0].filesCommand, [
    "ssh",
    "box",
  ]);
  for (const bad of ["ssh box", [], [""], [1]])
    assert.throws(
      () => config({ ...linux(), filesCommand: bad }),
      /filesCommand/,
    );
  assert.throws(() => config({ ...mac, filesCommand: ["x"] }), /filesCommand/);
});
