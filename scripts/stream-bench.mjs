// The receiving side of agent/mac/examples/stream_bench.rs: a headless Chrome takes the
// synthetic screen like the page does, reads the frame number drawn in every picture, and
// reports how long each frame took from the capture to the receiver and to the screen.
//
//   node scripts/stream-bench.mjs pages pages.nv12      (once: the pictures the screen shows)
//   ssh -N -L 18479:127.0.0.1:18479 <mac> &
//   PW_CORE=/path/to/node_modules/playwright-core node scripts/stream-bench.mjs [seconds] [WxH]
//
// Delays are from the capture to the browser having the whole frame ("arrived") and to its place
// on the screen ("shown"). The two clocks are compared over the control port, which is good to a
// few ms. An agent without /now is measured against its fastest frames instead.
// DRAG=1 drags the window of an agent started with SCENE=drag instead: from the pointer's move to
// the window on the screen. LIMIT_MBPS, JITTER_MS, LOSS (percent) and BURST_MS
// (everything lost for that long, about once a second) put a slower or unsteady path in between.
import { createRequire } from "node:module";
import { createSocket } from "node:dgram";
import { readFileSync, writeFileSync } from "node:fs";

const { chromium } = createRequire(import.meta.url)(
  process.env.PW_CORE || "playwright-core",
);
if (process.argv[2] === "pages") {
  await makePages(process.argv[3] || "pages.nv12");
  process.exit(0);
}
const seconds = Number(process.argv[2] || 60);
const size = process.argv[3] || "2130x1198";
const control = process.env.CONTROL || "http://127.0.0.1:18479";
const limit = Number(process.env.LIMIT_MBPS || 0);
const jitter = Number(process.env.JITTER_MS || 0);
const loss = Number(process.env.LOSS || 0) / 100;
const burst = Number(process.env.BURST_MS || 0);
const drag = process.env.DRAG === "1";

// From the moment the pointer was at a place to the moment the window is shown there.
function reportDrag() {
  const list = (values, digits = 0) => {
    const v = [...values].sort((a, b) => a - b);
    return [0.5, 0.9, 0.99, 1]
      .map((p) =>
        v[Math.min(v.length - 1, Math.floor(v.length * p))].toFixed(digits),
      )
      .join(" ");
  };
  const start = result.seen[0][1] + 2500;
  const shown = [];
  for (const [n, , at] of result.seen)
    if (result.moved[n - 1] && at > start && n !== shown.at(-1)?.n)
      shown.push({ n, at, lag: at - result.moved[n - 1][0] });
  const seconds = (shown.at(-1).at - shown[0].at) / 1000;
  const gaps = shown.slice(1).map((s, i) => s.at - shown[i].at);
  const mean = shown.reduce((sum, s) => sum + s.lag, 0) / shown.length;
  const uneven = Math.sqrt(
    shown.reduce((sum, s) => sum + (s.lag - mean) ** 2, 0) / shown.length,
  );
  const backwards = shown.filter((s, i) => i && s.n < shown[i - 1].n).length;
  const kb = log.encoded
    .filter(([at]) => at > 2500)
    .map(([, bytes]) => bytes / 1000);
  const rates = log.rates
    .filter(([at, kind]) => kind === "e" && at > 2500)
    .map(([, , bps]) => bps / 1e6);
  console.log(
    `drag${limit ? `, ${limit} Mbit/s` : ""}${jitter ? `, stalls of ~${jitter} ms` : ""}${loss ? `, ${loss * 100} % loss` : ""}${burst ? `, all lost for ~${burst} ms` : ""}: ` +
      `${(shown.length / seconds).toFixed(0)} pictures/s; lag ms p50/90/99/max ${list(shown.map((s) => s.lag))}, uneven by ${uneven.toFixed(0)}; ` +
      `gaps ${list(gaps)}; over 50 ms ${(gaps.filter((g) => g > 50).length / seconds).toFixed(1)}/s; backwards ${backwards}; ` +
      `KB a frame ${list(kb)}; path min ${Math.min(...rates).toFixed(1)} median ${list(rates, 1).split(" ")[0]} Mbit/s; lost ${result.stats.packetsLost}`,
  );
}

// Two pages of 3840x5400 below each other, as NV12: this repository's code in a dark editor and
// its README as a light web page.
async function makePages(file) {
  const text = (path) =>
    readFileSync(new URL(path, import.meta.url), "utf8")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;");
  const code = text("../src/agent.ts").split("\n").slice(0, 280);
  const lines = code.map(
    (line, i) => `<i>${i + 1}</i>${line.replace(/(\/\/.*)$/, "<u>$1</u>")}`,
  );
  const column = (from) => `<pre>${lines.slice(from).join("\n")}</pre>`;
  const prose = text("../README.md").split("\n\n").slice(3, 60);
  const pages = [
    `<style>body{margin:0;background:#1e1e2e;color:#cdd6f4;font:14px/19px monospace;display:flex}pre{margin:0;padding:16px}i{color:#585b70;display:inline-block;width:44px}u{color:#a6e3a1;text-decoration:none}</style>${column(0)}${column(90)}`,
    `<style>body{margin:0;color:#222;font:16px/26px sans-serif}main{width:1100px;margin:auto;columns:2}div{height:260px;border-radius:12px;background:conic-gradient(#f66,#fc6,#6c9,#69f,#c6f,#f66)}</style><main>${prose.map((p, i) => `${i % 7 ? "" : "<div></div>"}<p>${p}</p>`).join("")}</main>`,
  ];
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1920, height: 2700 },
    deviceScaleFactor: 2,
  });
  const luma = [];
  const chroma = [];
  for (const html of pages) {
    await page.setContent(html);
    const png = (await page.screenshot()).toString("base64");
    const planes = await page.evaluate(async (png) => {
      const picture = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${png}`)).blob(),
      );
      const { width: w, height: h } = picture;
      const context = new OffscreenCanvas(w, h).getContext("2d");
      context.drawImage(picture, 0, 0);
      const d = context.getImageData(0, 0, w, h).data;
      const y = new Uint8Array(w * h);
      const uv = new Uint8Array((w * h) / 2);
      for (let i = 0; i < w * h; i++) {
        const [r, g, b] = [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]];
        y[i] = 16 + 0.1826 * r + 0.6142 * g + 0.062 * b;
        const [row, x] = [Math.floor(i / w), i % w];
        if (row % 2 || x % 2) continue;
        uv[(row / 2) * w + x] = 128 - 0.1006 * r - 0.3386 * g + 0.4392 * b;
        uv[(row / 2) * w + x + 1] = 128 + 0.4392 * r - 0.3989 * g - 0.0403 * b;
      }
      const base64 = async (bytes) =>
        new Promise((done) => {
          const reader = new FileReader();
          reader.onload = () => done(reader.result.split(",")[1]);
          reader.readAsDataURL(new Blob([bytes]));
        });
      return [await base64(y), await base64(uv)];
    }, png);
    luma.push(Buffer.from(planes[0], "base64"));
    chroma.push(Buffer.from(planes[1], "base64"));
  }
  await browser.close();
  writeFileSync(file, Buffer.concat([...luma, ...chroma]));
}

// A path of `limit` Mbit/s with a 150 ms queue and now and then a stall of `jitter` ms (what
// Wi-Fi does), between the browser and the Mac.
async function slowPath(ip, port) {
  const near = createSocket("udp4");
  const far = createSocket("udp4");
  let peer;
  let free = 0;
  let stallUntil = 0;
  let dropped = 0;
  const now = () => performance.now();
  const queue = [];
  const back = [];
  const pump = () => {
    const t = now();
    while (queue.length && queue[0].at <= t)
      near.send(queue.shift().data, peer.port, peer.address);
    while (back.length && back[0].at <= t)
      far.send(back.shift().data, port, ip);
  };
  setInterval(pump, 1);
  if (jitter)
    (function stall() {
      setTimeout(
        () => {
          stallUntil = now() + jitter * (0.5 + Math.random());
          stall();
        },
        200 + Math.random() * 800,
      );
    })();
  let deafUntil = 0;
  if (burst)
    (function deaf() {
      setTimeout(
        () => {
          deafUntil = now() + burst * (0.5 + Math.random());
          deaf();
        },
        500 + Math.random() * 1000,
      );
    })();
  const isLost = () => now() < deafUntil || Math.random() < loss;
  far.on("message", (data) => {
    if (!peer || isLost()) return;
    const t = now();
    let at = Math.max(t, stallUntil);
    if (limit) {
      free = Math.max(free, t) + (data.length * 8) / (limit * 1000);
      if (free - t > 150) {
        free -= (data.length * 8) / (limit * 1000);
        dropped++;
        return;
      }
      at = Math.max(at, free);
    }
    if (queue.length) at = Math.max(at, queue.at(-1).at);
    queue.push({ at, data });
    pump();
  });
  near.on("message", (data, from) => {
    peer = from;
    if (isLost()) return;
    back.push({ at: Math.max(now(), stallUntil), data });
    pump();
  });
  await new Promise((done) => near.bind(0, "127.0.0.1", done));
  return { port: near.address().port, dropped: () => dropped };
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.on("pageerror", (e) => console.error(String(e)));
await page.goto("about:blank");
let slow;
await page.exposeFunction("signal", async (sdp) => {
  const answer = await (
    await fetch(`${control}/offer/${size}`, { method: "POST", body: sdp })
  ).text();
  if (!answer.startsWith("v=0")) throw new Error(answer);
  if (!limit && !jitter && !loss && !burst) return answer;
  const candidate = /^(a=candidate:\S+ \d+ udp \d+ )(\S+) (\d+)(?= typ host)/im;
  const [, head, ip, port] = candidate.exec(answer);
  slow = await slowPath(ip, Number(port));
  return answer.replace(candidate, `${head}127.0.0.1 ${slow.port}`);
});
await page.exposeFunction("agentClock", async () => {
  const text = await (await fetch(`${control}/now`)).text();
  return text ? Number(text) : null;
});
const result = await page.evaluate(
  async ([seconds, drag]) => {
    const video = document.createElement("video");
    Object.assign(video, { muted: true, autoplay: true, playsInline: true });
    video.style.cssText = "width:100vw;height:100vh;object-fit:contain";
    document.body.style.margin = 0;
    document.body.append(video);
    const pc = new RTCPeerConnection({ iceServers: [] });
    const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
    const codecs = RTCRtpReceiver.getCapabilities("video").codecs;
    transceiver.setCodecPreferences(
      codecs.filter((c) => /h264|rtx/i.test(c.mimeType)),
    );
    transceiver.receiver.jitterBufferTarget = 0;
    const input = pc.createDataChannel("input", { ordered: true });
    // An agent may open a channel of its own for the moves; the page uses it when it is there.
    let moves = input;
    pc.ondatachannel = (e) => {
      if (e.channel.label === "moves") moves = e.channel;
    };
    pc.ontrack = (e) => (video.srcObject = new MediaStream([e.track]));
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((r) =>
      pc.iceGatheringState === "complete" ? r() : setTimeout(r, 600),
    );
    await pc.setRemoteDescription({
      type: "answer",
      sdp: await window.signal(pc.localDescription.sdp),
    });
    const CELLS = 20;
    const canvas = new OffscreenCanvas(CELLS * 4, 4);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const seen = [];
    const read = () => {
      const cell = (64 / 3840) * video.videoWidth;
      context.drawImage(video, 0, 0, CELLS * cell, cell, 0, 0, CELLS * 4, 4);
      const d = context.getImageData(0, 2, CELLS * 4, 1).data;
      const bit = (i) => (d[(i * 4 + 2) * 4 + 1] > 128 ? 1 : 0);
      let id = 0;
      let ones = 0;
      for (let i = 0; i < 16; i++) if (bit(i + 2)) ((id |= 1 << i), ones++);
      return bit(0) && !bit(1) && bit(18) === ones % 2 && bit(19) !== bit(18)
        ? id
        : -1;
    };
    const start = performance.now();
    // The picture of every still period 600 ms after its last change (what the eye rests on).
    const stills = [];
    let lastId = -1;
    let changedAt = 0;
    const still = () => {
      if (
        lastId < 0 ||
        performance.now() - changedAt < 600 ||
        stills.length >= 6
      )
        return;
      if (stills.some(([id]) => id === lastId)) return;
      const shot = new OffscreenCanvas(video.videoWidth, video.videoHeight);
      shot.getContext("2d").drawImage(video, 0, 0);
      stills.push([lastId, shot]);
    };
    const receiver = [];
    const inbound = async () => {
      let stats;
      (await pc.getStats()).forEach((s) => {
        if (s.type === "inbound-rtp" && s.kind === "video") stats = { ...s };
      });
      return stats;
    };
    // A hand moves the window back and forth; a mouse reports 125 times a second.
    const moved = [];
    const mover =
      drag &&
      setInterval(() => {
        if (moves.readyState !== "open") return;
        const n = moved.length + 1;
        const x = 0.25 + 0.2 * Math.sin((performance.now() / 1000) * 2.2);
        moved.push([performance.now(), x]);
        moves.send(
          JSON.stringify({ type: "pointer", x, y: 0.3 + n * 1e-7, n }),
        );
      }, 8);
    const watching = setInterval(
      async () => receiver.push([performance.now(), await inbound()]),
      1000,
    );
    await new Promise((done) => {
      const tick = (now, m) => {
        const id = read();
        seen.push([id, m.receiveTime ?? now, m.expectedDisplayTime]);
        if (id !== lastId) ((lastId = id), (changedAt = performance.now()));
        else if (id >= 0) still();
        if (now - start > seconds * 1000) done();
        else video.requestVideoFrameCallback(tick);
      };
      video.requestVideoFrameCallback(tick);
      setTimeout(done, seconds * 1000 + 3000);
    });
    clearInterval(watching);
    if (mover) clearInterval(mover);
    let offset;
    let best = 1e9;
    for (let i = 0; i < 40; i++) {
      const before = performance.now();
      const theirs = await window.agentClock();
      const took = performance.now() - before;
      if (theirs !== null && took < best)
        ((best = took), (offset = before + took / 2 - theirs));
    }
    const stats = await inbound();
    const pictures = [];
    for (const [id, shot] of stills) {
      const bytes = new Uint8Array(
        await (await shot.convertToBlob()).arrayBuffer(),
      );
      let text = "";
      for (let i = 0; i < bytes.length; i += 8192)
        text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      pictures.push([id, btoa(text)]);
    }
    return {
      seen,
      moved,
      stats,
      receiver,
      pictures,
      offset,
      best,
      size: [video.videoWidth, video.videoHeight],
    };
  },
  [seconds, drag],
);
const log = await (await fetch(`${control}/log`)).json();
await browser.close();

if (drag) {
  reportDrag();
  if (process.env.OUT) {
    delete result.pictures;
    writeFileSync(process.env.OUT, JSON.stringify({ result, log }));
  }
  process.exit(0);
}
const sent = new Map(log.frames.map(([id, at, what]) => [id, { at, what }]));
const frames = [];
const known = new Set();
for (const [id, received, shown] of result.seen) {
  const from = sent.get(id);
  if (!from || known.has(id)) continue;
  known.add(id);
  frames.push({ id, ...from, received, shown });
}
const from = 2500; // the start of a session is another matter
const q = (list, p) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length
    ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))])
    : NaN;
};
const base =
  result.offset ??
  q(
    frames.map((f) => f.received - f.at),
    0.05,
  );
const baseShown =
  result.offset ??
  q(
    frames.map((f) => f.shown - f.at),
    0.05,
  );
let before = -1e9;
for (const [id, at] of log.frames) {
  sent.get(id).first = at - before > 250;
  before = at;
}
const last = Math.max(...frames.map((f) => f.at));
const row = (name, pick) => {
  const all = log.frames.filter(
    ([id, at]) => at > from && at <= last && pick(sent.get(id)),
  );
  const got = frames.filter((f) => f.at > from && pick(sent.get(f.id)));
  const wait = got.map((f) => f.received - f.at - base);
  const show = got.map((f) => f.shown - f.at - baseShown);
  // Pictures a second while something moves: the gaps between shown frames under 250 ms.
  const gaps = got
    .map((f, i) => (i ? f.shown - got[i - 1].shown : 1e9))
    .filter((g) => g < 250);
  console.log(
    `${name.padEnd(26)} sent ${String(all.length).padStart(5)}  seen ${String(Math.round((got.length / all.length) * 100)).padStart(3)} %` +
      `  arrived p50 ${q(wait, 0.5)} p90 ${q(wait, 0.9)} p99 ${q(wait, 0.99)} max ${q(wait, 1)} ms` +
      `  shown p50 ${q(show, 0.5)} p99 ${q(show, 0.99)} max ${q(show, 1)}  gaps p50 ${q(gaps, 0.5)} p95 ${q(gaps, 0.95)} max ${q(gaps, 1)}`,
  );
};
console.log(
  `--- ${size} (${result.size.join("x")}), ${seconds} s${limit ? `, ${limit} Mbit/s` : ""}${jitter ? `, stalls of ~${jitter} ms` : ""}; clocks ${result.offset === undefined ? "not compared" : `within ${(result.best / 2).toFixed(1)} ms`}`,
);
row("all", () => true);
row("first after a still screen", (f) => f.first);
row("typing", (f) => f.what === "type");
row("window switch", (f) => f.what === "switch");
row("scroll", (f) => f.what === "scroll");
row("long movement", (f) => f.what === "move");
const s = result.stats;
const encoded = log.encoded.filter(([at]) => at > from);
const kb = (list) =>
  `${q(
    list.map(([, b]) => b / 1000),
    0.5,
  )}/${q(
    list.map(([, b]) => b / 1000),
    0.9,
  )}/${q(
    list.map(([, b]) => b / 1000),
    1,
  )}`;
console.log(
  `encoded ${encoded.length}: KB p50/p90/max ${kb(encoded)}, keyframes ${encoded.filter((e) => e[2]).length} (${kb(encoded.filter((e) => e[2]))}), ` +
    `encoder ms p50 ${q(
      encoded.map((e) => e[3]),
      0.5,
    )} p90 ${q(
      encoded.map((e) => e[3]),
      0.9,
    )} max ${q(
      encoded.map((e) => e[3]),
      1,
    )}; decoded ${s.framesDecoded}`,
);
const estimates = log.rates
  .filter(([at, kind]) => kind === "e" && at > from)
  .map(([, , bps]) => bps / 1e6);
console.log(
  `received ${((s.bytesReceived * 8) / seconds / 1e6).toFixed(1)} Mbit/s, keyframes ${s.keyFramesDecoded}, lost ${s.packetsLost}, resent ${s.retransmittedPacketsReceived}, ` +
    `freezes ${s.freezeCount}, dropped ${s.framesDropped}; estimate min ${Math.min(...estimates).toFixed(2)} p10 ${(
      q(
        estimates.map((e) => e * 100),
        0.1,
      ) / 100
    ).toFixed(1)} median ${(
      q(
        estimates.map((e) => e * 100),
        0.5,
      ) / 100
    ).toFixed(1)} Mbit/s, ` +
    `under 2: ${estimates.filter((e) => e < 2).length}, keyframe requests ${log.rates.filter(([, k]) => k === "k").length}, decoder ${s.decoderImplementation}`,
);
// How long the browser holds frames back, second by second: buffer ms (its target), frames shown
// of those decoded, and packets asked for again.
console.log(
  "browser, per second: " +
    result.receiver
      .slice(1)
      .map(([, b], i) => {
        const a = result.receiver[i][1];
        const n = b.jitterBufferEmittedCount - a.jitterBufferEmittedCount || 1;
        const held = (key) => Math.round(((b[key] - a[key]) / n) * 1000);
        return `${held("jitterBufferDelay")}(${held("jitterBufferTargetDelay")})${b.nackCount > a.nackCount ? `!${b.nackCount - a.nackCount}` : ""}`;
      })
      .join(" "),
);
if (process.env.OUT) {
  for (const [id, png] of result.pictures)
    writeFileSync(`${process.env.OUT}.${id}.png`, Buffer.from(png, "base64"));
  delete result.pictures;
  writeFileSync(process.env.OUT, JSON.stringify({ result, log }));
}
process.exit(0);
