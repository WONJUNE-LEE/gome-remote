import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

// An answer that is not a success: thrown anywhere in a request, sent in one place.
export class Refusal extends Error {
  constructor(status, error, code) {
    super(error);
    this.status = status;
    this.body = { error, ...(code ? { code } : {}) };
  }
}

// What the caller sent cannot be used.
export const badInput = () =>
  new Refusal(400, "요청을 처리할 수 없습니다. 입력값을 확인해주세요.");

export function json(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}
export function noContent(res) {
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

// The request's body. Bodies are never logged.
export async function readBody(req, limit) {
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new Refusal(413, "Request too large.");
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof Refusal ? error : badInput();
  }
  return Buffer.concat(chunks);
}

// The request's JSON object.
export async function readObject(req, limit = 8192) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Refusal(415, "JSON required.");
  const body = await readBody(req, limit);
  let value;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    throw badInput();
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw badInput();
  return value;
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
// The built page. Vite puts a hash of the content in every name under assets/, so those
// never change; everything else is checked again on every load.
export async function serveFile(req, res, dist, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD")
    throw new Refusal(405, "Method not allowed.");
  let path = "index.html";
  if (pathname !== "/")
    try {
      path = decodeURIComponent(pathname).slice(1);
    } catch {
      throw badInput();
    }
  const file = resolve(dist, path);
  const type = TYPES[extname(file)];
  if (!type || !file.startsWith(`${resolve(dist)}/`))
    throw new Refusal(404, "Not found.");
  let content;
  try {
    content = await readFile(file);
  } catch {
    throw new Refusal(404, "Not found.");
  }
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": path.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  res.end(req.method === "HEAD" ? undefined : content);
}
