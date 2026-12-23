// /blox/: serves Roblox's browser client (webblox).
//
//   /blox/                          the page (webblox/): its UI, its backend, its service worker
//   /blox/epoxy.mjs                 the Wisp client that backend uses
//   /blox/engine/…                  Roblox's engine, from vendor/webblox/engine/
//                                   (npm run fetch:webblox), else from Roblox's CDN
//   /blox/engine-auto[~<relay>]/…   the same engine with the gameplay relay (webblox/relay.js) in
//                                   front of WebClient.js, the script every engine thread loads.
//                                   <relay> is another relay's wss:// address in base64url: the
//                                   engine's worker threads can't read the page's settings.
//
// Every answer is cross-origin isolated: the engine runs on threads over shared WebAssembly
// memory, which needs SharedArrayBuffer. File serving follows x8rr/webblox-built's
// server/blox.ts; the relay in front of WebClient.js follows ytsodacan/webblox's server.mjs.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";

export const BLOX_PREFIX = "/blox/";

const PAGE_FILES = new Set(["index.html", "account.html", "host.js", "host.css", "gingerbread.css", "signin.js", "backend.js", "roblox.js", "sw.js"]);
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".otf": "font/otf",
  ".png": "image/png",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};
const typeOf = (path) => MIME_TYPES[extname(path).toLowerCase()];
const ENGINE_URL = /^engine(?:-auto(?:~([A-Za-z0-9_-]{1,700}))?)?\//;
// Engine file names as the engine's own file list writes them.
const ENGINE_PATH = /^[A-Za-z0-9_@ .()+-]+(?:\/[A-Za-z0-9_@ .()+-]+)*$/;

const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
};

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers, ...ISOLATION });
  res.end(text);
}
const notFound = (res) => sendText(res, 404, "Not found");

async function fileInfo(path) {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? info : null;
}

// Sends a file or, when it's given, a body made from one. Revalidated on every load (no-cache +
// last-modified): the engine keeps the same paths across versions, so a cached WebClient.js must
// never outlive the WebClient.wasm it was built with.
function send(req, res, { type, mtimeMs, size, encoding, file, body }) {
  const headers = {
    "content-type": type || "application/octet-stream",
    "cache-control": "no-cache",
    "last-modified": new Date(mtimeMs).toUTCString(),
    ...(encoding ? { "content-encoding": encoding, vary: "Accept-Encoding" } : {}),
    ...ISOLATION,
  };
  const since = Date.parse(req.headers["if-modified-since"] ?? "");
  if (Number.isFinite(since) && Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000)) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, "content-length": size });
  if (req.method === "HEAD" || body) res.end(req.method === "HEAD" ? undefined : body);
  else createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

// The wss:// address (ws:// only to this computer) in an engine-auto~<relay>/ path, or null.
function relayAddress(encoded) {
  try {
    const url = new URL(Buffer.from(encoded, "base64url").toString("utf8"));
    const local = url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    return (url.protocol === "wss:" || local) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function createBloxHandler(paths) {
  const host = resolve(paths.host);
  const engine = resolve(paths.engine);
  const relayScript = resolve(host, "relay.js");

  async function sendFile(req, res, path) {
    const info = await fileInfo(path);
    if (!info) return false;
    // fetch-webblox.mjs leaves a gzip copy of the 100 MB engine binary.
    const gzip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "") ? await fileInfo(`${path}.gz`) : null;
    send(req, res, {
      type: typeOf(path),
      mtimeMs: info.mtimeMs,
      size: (gzip ?? info).size,
      encoding: gzip && "gzip",
      file: gzip ? `${path}.gz` : path,
    });
    return true;
  }

  async function sendRelayed(req, res, path, relay) {
    const [info, relayInfo] = await Promise.all([fileInfo(path), fileInfo(relayScript)]);
    if (!info || !relayInfo) return false;
    const body = Buffer.concat([
      Buffer.from(relay ? `globalThis.__potassiumRelayServer = ${JSON.stringify(relay)};\n` : ""),
      await readFile(relayScript),
      Buffer.from("\n;\n"),
      await readFile(path),
    ]);
    send(req, res, { type: typeOf(path), mtimeMs: Math.max(info.mtimeMs, relayInfo.mtimeMs), size: body.length, body });
    return true;
  }

  // The engine's file list is what it prefetches, not a promise that it asks for nothing else, so
  // a file that isn't on disk comes from the CDN folder the engine was downloaded from.
  async function sendFromCdn(req, res, path) {
    const source = await readFile(resolve(engine, "version.json"), "utf8").then((text) => JSON.parse(text).source).catch(() => null);
    if (typeof source !== "string" || !source.startsWith("https://setup.rbxcdn.com/webclient/")) return notFound(res);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const upstream = await fetch(`${source}/${encodeURI(path)}`, { method: req.method, signal: abort.signal }).catch(() => null);
    if (!upstream?.ok) return notFound(res);
    res.writeHead(200, {
      "content-type": typeOf(path) || upstream.headers.get("content-type") || "application/octet-stream",
      "cache-control": "no-cache",
      ...ISOLATION,
    });
    if (req.method === "HEAD" || !upstream.body) res.end();
    else Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
  }

  async function sendEngine(req, res, relative) {
    const [prefix, encoded] = ENGINE_URL.exec(relative);
    const relay = encoded ? relayAddress(encoded) : null;
    if (encoded && !relay) return notFound(res);
    const name = relative.slice(prefix.length);
    if (!ENGINE_PATH.test(name) || name.split("/").some((part) => part === "." || part === "..")) return notFound(res);
    const path = resolve(engine, name);
    if (!path.startsWith(`${engine}${sep}`)) return notFound(res);
    if (name === "WebClient.js" && prefix !== "engine/") return (await sendRelayed(req, res, path, relay)) || notFound(res);
    // WasmPlayer.js asks for WebClient.wasm.br and .gz before WebClient.wasm. With the engine on
    // disk, send it on to the plain name, which sendFile answers with the 36 MB gzip copy, instead
    // of relaying Roblox's .br decoded (100 MB) from the CDN each time.
    if (/\.(br|gz)$/.test(path) && (await fileInfo(path.slice(0, -3)))) return notFound(res);
    return (await sendFile(req, res, path)) || sendFromCdn(req, res, name);
  }

  // Express middleware: handles /blox and /blox/*, passes everything else on.
  return async function handleBlox(req, res, next) {
    // Split by hand: new URL() throws on an address like "//", which would take the server down.
    const [, pathname, search] = /^([^?]*)(.*)$/s.exec(req.url);
    if (pathname === "/blox") {
      res.writeHead(308, { location: `${BLOX_PREFIX}${search}` });
      return res.end();
    }
    if (!pathname.startsWith(BLOX_PREFIX)) return next();
    if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "Method not allowed", { allow: "GET, HEAD" });
    try {
      let relative;
      try {
        relative = decodeURIComponent(pathname.slice(BLOX_PREFIX.length)) || "index.html";
      } catch {
        return notFound(res);
      }
      if (ENGINE_URL.test(relative)) return await sendEngine(req, res, relative);
      const page = relative === "epoxy.mjs" ? resolve(paths.epoxy) : PAGE_FILES.has(relative) ? resolve(host, relative) : null;
      if (!page || !(await sendFile(req, res, page))) notFound(res);
    } catch (error) {
      console.error("[blox]", pathname, error);
      if (!res.headersSent) sendText(res, 500, "Server error");
      else res.destroy(error);
    }
  };
}
