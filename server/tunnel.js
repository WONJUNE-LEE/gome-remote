import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import Parser from "../vendor/parser.js";

// Client -> guacd: input is tiny, so a backlog this large means guacd has stalled.
const MAX_QUEUE = 4 * 1024 * 1024;
// guacd -> client: a slow browser must slow guacd down, not end the session. Above the
// high-water mark we stop reading from guacd (TCP backpressure throttles it, and guacd
// already drops frames from the client's `sync` acknowledgements); below the low-water
// mark we read again. The hard cap only bounds memory against a client that never drains.
export const HIGH_WATER = 1024 * 1024;
export const LOW_WATER = 256 * 1024;
export const HARD_CAP = 32 * 1024 * 1024;
export const instruction = (...parts) =>
  Parser.toInstruction(parts.map((p) => (p == null ? "" : String(p))));

export function bridge(ws, connection, port, { log = console.error } = {}) {
  const socket = net.connect(port, "127.0.0.1");
  const decoder = new StringDecoder("utf8");
  const parser = new Parser();
  let phase = "args";
  let closed = false;
  // What guacd sent up to the end of the handshake, and how much of it the parser has used.
  let handshake = "";
  let parsed = 0;
  let paused = false;
  let inFlight = 0;
  const timeout = setTimeout(
    () => fail("Desktop handshake timed out."),
    15_000,
  );
  function send(data) {
    if (closed || ws.readyState !== 1) return;
    const size = Buffer.byteLength(data);
    if (ws.bufferedAmount + size > HARD_CAP) {
      log(
        `Gome Remote closed a tunnel: ws-queue-cap bufferedAmount=${ws.bufferedAmount} instruction=${size} cap=${HARD_CAP}`,
      );
      return close();
    }
    inFlight++;
    ws.send(data, (error) => {
      inFlight--;
      if (error) return close();
      // The frame reached the OS. Read from guacd again once the queue is low (or empty,
      // which also guarantees a paused tunnel can never wait for a callback that won't come).
      if (paused && (inFlight === 0 || ws.bufferedAmount <= LOW_WATER))
        resume();
    });
    if (!paused && ws.bufferedAmount > HIGH_WATER) {
      paused = true;
      socket.pause();
    }
  }
  function resume() {
    paused = false;
    if (!closed) socket.resume();
  }
  function write(data) {
    if (closed) return;
    if (socket.writableLength + Buffer.byteLength(data) > MAX_QUEUE)
      return close();
    socket.write(data);
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    socket.destroy();
    if (ws.readyState === 1) ws.close(1000, "Desktop connection closed.");
  }
  function fail(message) {
    send(instruction("error", message, 0x0200));
    close();
  }
  // Reads the handshake only.
  parser.oninstruction = (opcode, args) => {
    if (closed || phase === "connected") return;
    const text = instruction(opcode, ...args);
    parsed += text.length;
    if (opcode === "error") {
      send(text);
      return close();
    }
    if (phase === "args") {
      if (opcode !== "args") return fail("Invalid desktop handshake.");
      phase = "ready";
      const settings = connection.settings;
      write(instruction("size", settings.width, settings.height, settings.dpi));
      write(instruction("audio"));
      write(instruction("video"));
      write(instruction("image", "image/png", "image/jpeg"));
      if (args.some((arg) => arg.startsWith("VERSION_")))
        write(instruction("timezone", "Asia/Seoul"));
      write(
        instruction(
          "connect",
          ...args.map((arg) =>
            arg.startsWith("VERSION_") ? "VERSION_1_1_0" : settings[arg],
          ),
        ),
      );
      // The adapter retains no long-lived credential copy after authentication parameters are sent.
      delete settings.password;
      return;
    }
    if (opcode !== "ready") return fail("Desktop did not become ready.");
    phase = "connected";
    clearTimeout(timeout);
    send(instruction("", args[0]));
  };
  socket.setTimeout(90_000, () => fail("Desktop connection timed out."));
  socket.on("connect", () => write(instruction("select", connection.type)));
  socket.on("data", (chunk) => {
    const text = decoder.write(chunk);
    // The desktop itself goes through as it comes, cut anywhere: the page's own parser puts
    // an instruction together from as many messages as it takes.
    if (phase === "connected") {
      if (text) send(text);
      return;
    }
    handshake += text;
    try {
      parser.receive(text);
    } catch {
      return fail("Invalid desktop data.");
    }
    if (phase === "connected") {
      // The chunk that ends the handshake can already hold desktop data.
      const rest = handshake.slice(parsed);
      handshake = "";
      if (rest) send(rest);
    } else if (handshake.length > 128 * 1024)
      fail("Desktop handshake too large.");
  });
  socket.on("error", () => fail("Desktop service unavailable."));
  socket.on("close", close);
  ws.on("message", (data, binary) => {
    if (binary || phase !== "connected") return close();
    write(data);
  });
  ws.on("close", close);
  ws.on("error", close);
  return close;
}
