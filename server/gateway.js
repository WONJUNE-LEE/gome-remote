import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";
import { bridge } from "./tunnel.js";
import { ManageError } from "./targets.js";
import { AgentError, createAgentClient } from "./agent-client.js";
import { createLinuxFiles } from "./linux-files.js";
import {
  Refusal,
  badInput,
  json,
  noContent,
  readBody,
  readObject,
  serveFile,
} from "./http.js";

export const FORBIDDEN_LOGIN_MESSAGE =
  "이 기기의 Tailscale 계정으로는 쓸 수 없습니다.";
// What the page is told when the Mac agent refuses or cannot be reached (spec D7).
export const AGENT_MESSAGES = {
  permission:
    "Mac에서 화면 기록·손쉬운 사용 권한이 필요합니다. Mac (VNC)로 들어가 허용할 수 있습니다.",
  unavailable: "연결할 수 없습니다.",
};
const AGENT_BODY_LIMIT = 64 * 1024;
// 2 MiB of a file and the line that says where it goes (desktop/src/files.rs).
const FRAME_LIMIT = (2 << 20) + (64 << 10);
export const FILES_MESSAGES = {
  unsupported: "이 기기에는 파일을 붙여넣을 수 없습니다.",
  outdated:
    "Mac의 Gome Remote 에이전트를 새 버전으로 바꿔야 파일을 붙여넣을 수 있습니다.",
  space: "원격 컴퓨터에 남은 공간이 부족합니다.",
  unavailable: "원격 컴퓨터에 파일을 보낼 수 없습니다. 연결을 확인해주세요.",
  failed: "원격 컴퓨터에 파일을 저장하지 못했습니다.",
};

export class Tickets {
  #entries = new Map();
  constructor(now = Date.now, ttl = 20_000) {
    this.now = now;
    this.ttl = ttl;
  }
  sweep() {
    for (const [key, entry] of this.#entries)
      if (entry.expires <= this.now()) this.#entries.delete(key);
  }
  issue(value) {
    this.sweep();
    if (this.#entries.size >= 64)
      throw new Refusal(
        429,
        "대기 중인 연결이 너무 많습니다. 잠시 뒤 다시 시도해주세요.",
      );
    const ticket = randomBytes(32).toString("base64url");
    this.#entries.set(ticket, { value, expires: this.now() + this.ttl });
    return ticket;
  }
  take(ticket) {
    const entry = this.#entries.get(ticket);
    this.#entries.delete(ticket);
    return entry && entry.expires > this.now() ? entry.value : undefined;
  }
  clear() {
    this.#entries.clear();
  }
}

// The size limits of a session, shared by the Guacamole and the agent routes.
export function validateSize(width, height) {
  if (
    !Number.isInteger(width) ||
    width < 640 ||
    width > 3840 ||
    !Number.isInteger(height) ||
    height < 480 ||
    height > 2160
  )
    throw badInput();
}

// `credentials` comes from the gateway's credential store, never from the caller.
// VNC targets pass the stored username too (empty when there is none): guacd's VNC
// arguments include `username`, which Apple Remote Desktop authentication needs.
export function connectionSettings(target, credentials, size = {}) {
  const { username = "", password = "" } = credentials;
  const { width = 1440, height = 900 } = size;
  validateSize(width, height);
  return {
    connection: {
      type: target.protocol,
      settings: {
        hostname: target.hostname,
        port: String(target.port),
        username,
        password,
        width,
        height,
        dpi: 96,
        "read-only": false,
        "disable-copy": false,
        "disable-paste": false,
        ...(target.protocol === "rdp"
          ? {
              security: target.security || "nla",
              "ignore-cert": target.ignoreCertificate === true,
              "resize-method": "display-update",
              "server-layout": "en-us-qwerty",
              "enable-wallpaper": true,
              "enable-drive": false,
              "enable-printing": false,
              "disable-audio": true,
              "enable-audio-input": false,
            }
          : // 16-bit colour: measured on a 4K Mac, a full frame shrinks from 5.4 MB to
            // 2.0 MB. macOS refuses 8-bit (error 515), and non-default `encodings`
            // make it send ~32 MB per frame, so leave those alone.
            { "color-depth": 16, cursor: "local" }),
      },
    },
  };
}

function reachable(target) {
  return new Promise((resolveStatus) => {
    const socket = net.connect(target.port, target.hostname);
    const done = (online) => {
      socket.destroy();
      resolveStatus(online);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

// One line for the log: the stack is dropped.
const oneLine = (error) =>
  `${String(error?.name ?? "Error")}: ${String(error?.message ?? "").split(/\r?\n/, 1)[0]}`;

function loopbackOrigin(value) {
  try {
    const origin = new URL(value);
    return (
      origin.protocol === "http:" &&
      origin.hostname === "127.0.0.1" &&
      origin.port !== ""
    );
  } catch {
    return false;
  }
}

// `credentials.lookup(target)` resolves to {username, password} (rdp, vnc), {agentToken}
// (agent) or undefined. `agent` is the Mac agent client (server/agent-client.js).
export function createGateway(
  config,
  {
    credentials,
    manager,
    probe = reachable,
    dist = resolve("dist"),
    now = Date.now,
    agent = createAgentClient({ now }),
    log = console.error,
    linuxFiles = createLinuxFiles({ log }),
  } = {},
) {
  const tickets = new Tickets(now);
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
  });
  const sweep = setInterval(() => tickets.sweep(), 5000);
  sweep.unref();
  const csp =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  // Tailscale Serve sets this header from the authenticated tailnet identity and
  // overwrites any value the client sent. Requests that reach the socket without
  // passing through Serve carry no header, so they are refused. Only a development
  // configuration (devLogin, loopback origin) may stand in for a missing header.
  // Nothing else (no Authorization header, no token) ever identifies a caller.
  // Same rule as validateConfig, repeated here so a caller that skipped validation
  // still cannot enable devLogin on a real (tailnet) origin.
  const standIn = loopbackOrigin(config.publicOrigin)
    ? config.devLogin
    : undefined;
  const identify = (req) => {
    const header = req.headers["tailscale-user-login"];
    const login = typeof header === "string" && header ? header : standIn;
    return config.allowedLogins.includes(login) ? login : undefined;
  };
  // What the page may know of a target: no credential.
  const publicTarget = (t) => ({
    id: t.id,
    name: t.name,
    platform: t.platform,
    protocol: t.protocol,
    ...(t.profile ? { profile: t.profile } : {}),
    ...(t.protocol === "agent" || t.filesCommand ? { files: true } : {}),
    hostname: t.hostname,
  });

  // An agent target's "online" and state come from the agent's own status (cached, one
  // request at a time), not from a TCP probe.
  async function tile(t) {
    if (t.protocol !== "agent") {
      const [online, credential] = await Promise.all([
        probe(t),
        credentials.lookup(t),
      ]);
      return {
        ...publicTarget(t),
        persistent: t.persistent === true,
        online,
        ready: credential !== undefined,
      };
    }
    const credential = await credentials.lookup(t);
    const status = credential
      ? await agent.status(t, credential.agentToken)
      : undefined;
    return {
      ...publicTarget(t),
      persistent: false,
      online: status !== undefined,
      ready: credential !== undefined,
      ...(status ? { agent: status } : {}),
    };
  }

  // Device management (spec D1). The manager validates everything but the shape.
  const named = (input) => {
    if (typeof input.name !== "string" || !input.name.trim())
      throw new Refusal(400, "입력값을 확인하세요.");
    return input;
  };
  const manage = {
    async add(req, res, login) {
      const target = await manager.add(login, named(await readObject(req)));
      json(res, 201, { target: publicTarget(target) });
    },
    async rename(req, res, login, id) {
      const { name } = named(await readObject(req));
      const target = await manager.rename(login, id, name.trim());
      json(res, 200, { target: publicTarget(target) });
    },
    async setCredential(req, res, login, id) {
      await manager.setCredential(login, id, await readObject(req));
      noContent(res);
    },
    async remove(req, res, login, id) {
      await manager.remove(login, id);
      noContent(res);
    },
  };

  // The target a session asks for and its stored credential. Credentials live only on the
  // server; a client that sends one is either outdated or hostile, and the value must not
  // travel further. An agent token must never reach connectionSettings, nor the reverse.
  async function sessionTarget(input, isAgent, secrets) {
    if (secrets.some((key) => Object.hasOwn(input, key)))
      throw new Refusal(
        400,
        "자격 증명은 서버에 저장되어 있어 보낼 수 없습니다.",
      );
    const target = config.targets.find((t) => t.id === input.targetId);
    if (!target) throw new Refusal(404, "등록된 서버를 찾을 수 없습니다.");
    if ((target.protocol === "agent") !== isAgent)
      throw new Refusal(
        400,
        isAgent
          ? "이 서버는 에이전트 방식이 아닙니다."
          : "이 서버는 /api/agent-sessions 로 연결해야 합니다.",
      );
    const credential = await credentials.lookup(target);
    if (!credential)
      throw new Refusal(
        409,
        "이 서버는 아직 설정되지 않았습니다.",
        isAgent ? "setup" : undefined,
      );
    return { target, credential };
  }
  // RDP and VNC: a one-time ticket for the /tunnel WebSocket.
  async function startSession(req, res, login) {
    const input = await readObject(req);
    const { target, credential } = await sessionTarget(input, false, [
      "username",
      "password",
    ]);
    const { width, height } = input;
    const settings = connectionSettings(target, credential, { width, height });
    json(res, 201, {
      ticket: tickets.issue({ login, settings }),
      expiresIn: 20,
    });
  }
  // The Mac agent: relays the page's WebRTC offer and the agent's answer.
  async function startAgentSession(req, res) {
    const input = await readObject(req, AGENT_BODY_LIMIT);
    const { width, height, sdp } = input;
    if (typeof sdp !== "string" || !sdp.startsWith("v=0")) throw badInput();
    validateSize(width, height);
    const { target, credential } = await sessionTarget(input, true, [
      "agentToken",
      "username",
      "password",
    ]);
    let answer;
    try {
      answer = await agent.createSession(target, credential.agentToken, {
        width,
        height,
        sdp,
      });
    } catch (error) {
      if (error instanceof AgentError && error.kind === "rejected")
        throw new Refusal(409, AGENT_MESSAGES[error.code], error.code);
      // Anything that is not the client's own error is a bug here: say so once, in one
      // line with no secret (the token is cut out of the message).
      if (!(error instanceof AgentError))
        log(
          `Mac agent session for "${target.id}" failed unexpectedly: ${oneLine(error).split(credential.agentToken).join("[token]")}`,
        );
      // Bad token, timeout, unreachable, nonsense: the page only learns "unavailable".
      throw new Refusal(424, AGENT_MESSAGES.unavailable, "unavailable");
    }
    json(res, 200, { sdp: answer });
  }

  // Files pasted into a target, sent by the app in frames that go through as they are.
  // PUT brings a frame, POST ends the paste (the files become the remote clipboard),
  // DELETE gives it up.
  async function pasteFiles(req, res, _login, id, batch) {
    const frame =
      req.method === "PUT" ? await readBody(req, FRAME_LIMIT) : undefined;
    const target = config.targets.find((t) => t.id === id);
    if (!target) throw new Refusal(404, "등록된 서버를 찾을 수 없습니다.");
    let problem = "unsupported";
    if (target.protocol === "agent") {
      const credential = await credentials.lookup(target);
      problem = credential
        ? await agent.files(
            target,
            credential.agentToken,
            req.method,
            batch,
            frame,
          )
        : "unavailable";
    } else if (target.filesCommand) {
      const step = { PUT: "put", POST: "paste", DELETE: "remove" }[req.method];
      problem = await linuxFiles[step](target, batch, frame);
    }
    if (problem)
      throw new Refusal(
        409,
        FILES_MESSAGES[problem] ?? FILES_MESSAGES.failed,
        problem,
      );
    noContent(res);
  }

  // Method and path of every API call; a write also needs the page's own Origin.
  const routes = [
    [
      "GET",
      /^\/api\/targets$/,
      async (req, res) =>
        json(res, 200, {
          targets: await Promise.all(config.targets.map(tile)),
        }),
    ],
    ["POST", /^\/api\/sessions$/, startSession],
    ["POST", /^\/api\/agent-sessions$/, startAgentSession],
    ["POST", /^\/api\/targets$/, manage.add, "write"],
    ["PATCH", /^\/api\/targets\/([a-z0-9-]{1,64})$/, manage.rename, "write"],
    ["DELETE", /^\/api\/targets\/([a-z0-9-]{1,64})$/, manage.remove, "write"],
    [
      "PUT",
      /^\/api\/targets\/([a-z0-9-]{1,64})\/credential$/,
      manage.setCredential,
      "write",
    ],
    ...["PUT", "POST", "DELETE"].map((method) => [
      method,
      /^\/api\/targets\/([a-z0-9-]{1,64})\/files\/([0-9a-f]{32})$/,
      pasteFiles,
      "write",
    ]),
  ];
  async function answerApi(req, res, pathname) {
    const login = identify(req);
    if (!login) throw new Refusal(403, FORBIDDEN_LOGIN_MESSAGE, "login");
    const { origin } = req.headers;
    const foreign = () => new Refusal(403, "Origin rejected.", "origin");
    if (origin && origin !== config.publicOrigin) throw foreign();
    for (const [method, pattern, handler, write] of routes) {
      const match = method === req.method && pattern.exec(pathname);
      if (!match) continue;
      if (write && origin !== config.publicOrigin) throw foreign();
      return handler(req, res, login, match[1], match[2]);
    }
    throw new Refusal(404, "Not found.");
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    try {
      const { pathname } = URL.parse(req.url, "http://gateway") ?? {};
      if (!pathname) throw badInput();
      if (pathname === "/healthz" && req.method === "GET")
        json(res, 200, { ok: true });
      else if (pathname.startsWith("/api/"))
        await answerApi(req, res, pathname);
      else await serveFile(req, res, dist, pathname);
    } catch (error) {
      if (error instanceof Refusal) json(res, error.status, error.body);
      else if (error instanceof ManageError)
        json(res, error.status, { error: error.message });
      else {
        log(`${req.method} ${req.url.split("?")[0]} failed: ${oneLine(error)}`);
        if (res.headersSent) res.end();
        else json(res, 500, { error: "서버에서 문제가 생겼습니다." });
      }
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const reject = () =>
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    try {
      const url = new URL(req.url, "http://gateway");
      if (
        url.pathname !== "/tunnel" ||
        [...url.searchParams.keys()].some((k) => k !== "ticket")
      )
        return reject();
      // Browsers always send Origin on WebSocket handshakes; a missing or foreign
      // Origin is a non-browser or cross-site client.
      if (req.headers.origin !== config.publicOrigin) return reject();
      const login = identify(req);
      if (!login) return reject();
      if (sockets.clients.size >= 8) return reject();
      const pending = tickets.take(url.searchParams.get("ticket"));
      // A ticket is bound to the login that requested it.
      if (!pending || pending.login !== login) return reject();
      // Only server-generated settings reach guacd. Client query parameters cannot override them.
      sockets.handleUpgrade(req, socket, head, (ws) => {
        bridge(ws, pending.settings.connection, config.guacdPort);
      });
    } catch {
      reject();
    }
  });
  return {
    server,
    async close() {
      clearInterval(sweep);
      tickets.clear();
      linuxFiles.close();
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}
