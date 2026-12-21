// /blox/: Roblox's browser client (webblox). Node port of webblox's server/blox.ts
// (https://github.com/x8rr/webblox-built) for Potassium's Express server.
//
// Serves the host page (webblox/), the epoxy Wisp client it uses, and the engine
// that `npm run fetch:webblox` downloads into vendor/webblox/engine/.
// Every response is cross-origin isolated: the engine runs on threads over shared
// WebAssembly memory, which needs SharedArrayBuffer.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";

export const BLOX_PREFIX = "/blox/";

const HOST_FILES = new Set(["index.html", "host.js", "host.css", "sw.js"]);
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
// Engine content paths as the engine's metadata list writes them.
const ENGINE_PATH = /^[A-Za-z0-9_@ .()+-]+(?:\/[A-Za-z0-9_@ .()+-]+)*$/;

const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
};

function send(res, status, headers, body) {
  res.writeHead(status, { ...headers, ...ISOLATION });
  res.end(body);
}

function notFound(res) {
  send(res, 404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, "Not found");
}

async function fileInfo(path) {
  try {
    const info = await stat(path);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

export function createBloxHandler(paths) {
  const host = resolve(paths.host);
  const engine = resolve(paths.engine);
  const epoxy = resolve(paths.epoxy);

  // Revalidated on every load (no-cache + last-modified): the engine keeps the
  // same paths across versions, so a cached WebClient.js must never outlive the
  // WebClient.wasm it was built with.
  async function serveFile(req, res, path) {
    const info = await fileInfo(path);
    if (!info) return false;
    const headers = {
      "content-type": MIME_TYPES[extname(path).toLowerCase()] || "application/octet-stream",
      "cache-control": "no-cache",
      "last-modified": info.mtime.toUTCString(),
    };
    const since = Date.parse(req.headers["if-modified-since"] ?? "");
    if (Number.isFinite(since) && Math.floor(info.mtimeMs / 1000) <= Math.floor(since / 1000)) {
      send(res, 304, headers);
      return true;
    }
    let source = path;
    let size = info.size;
    // fetch-webblox.mjs leaves a gzip copy of the 100 MB engine binary.
    const gzip = await fileInfo(`${path}.gz`);
    if (gzip && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
      source = `${path}.gz`;
      size = gzip.size;
      headers["content-encoding"] = "gzip";
      headers.vary = "Accept-Encoding";
    }
    headers["content-length"] = String(size);
    res.writeHead(200, { ...headers, ...ISOLATION });
    if (req.method === "HEAD") res.end();
    else createReadStream(source).on("error", () => res.destroy()).pipe(res);
    return true;
  }

  // A wss:// address (ws:// only to this computer) without a user name or password, or null.
  function relayServer(encoded) {
    try {
      const url = new URL(Buffer.from(encoded, "base64url").toString("utf8"));
      const local = url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname);
      return (url.protocol === "wss:" || local) && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  async function serveWithRelay(req, res, path, mode, server) {
    const [info, relayInfo] = await Promise.all([fileInfo(path), fileInfo(resolve(host, "relay.js"))]);
    if (!info || !relayInfo) return false;
    const mtime = Math.max(info.mtimeMs, relayInfo.mtimeMs);
    const headers = {
      "content-type": MIME_TYPES[".js"],
      "cache-control": "no-cache",
      "last-modified": new Date(mtime).toUTCString(),
    };
    const since = Date.parse(req.headers["if-modified-since"] ?? "");
    if (Number.isFinite(since) && Math.floor(mtime / 1000) <= Math.floor(since / 1000)) {
      send(res, 304, headers);
      return true;
    }
    const body = Buffer.concat([
      Buffer.from(`globalThis.__potassiumRelayMode = ${JSON.stringify(mode)};\n`),
      Buffer.from(server ? `globalThis.__potassiumRelayServer = ${JSON.stringify(server)};\n` : ""),
      await readFile(resolve(host, "relay.js")),
      Buffer.from("\n;\n"),
      await readFile(path),
    ]);
    headers["content-length"] = String(body.length);
    res.writeHead(200, { ...headers, ...ISOLATION });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  // The metadata list is the engine's own prefetch list, not a promise that it
  // never asks for anything else, so a file missing from disk comes from the CDN
  // folder the engine was downloaded from.
  async function fromCdn(req, res, relative) {
    let source;
    try {
      source = JSON.parse(await readFile(resolve(engine, "version.json"), "utf8")).source;
    } catch {
      return notFound(res);
    }
    if (typeof source !== "string" || !source.startsWith("https://setup.rbxcdn.com/webclient/")) return notFound(res);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    let upstream;
    try {
      upstream = await fetch(`${source}/${encodeURI(relative)}`, { method: req.method, signal: abort.signal });
    } catch {
      return notFound(res);
    }
    if (!upstream.ok) return notFound(res);
    res.writeHead(200, {
      "content-type": MIME_TYPES[extname(relative).toLowerCase()] || upstream.headers.get("content-type") || "application/octet-stream",
      "cache-control": "no-cache",
      ...ISOLATION,
    });
    if (req.method === "HEAD" || !upstream.body) res.end();
    else Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
  }

  // Express middleware: handles /blox and /blox/*, passes everything else on.
  return async function handleBlox(req, res, next) {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/blox") {
      const search = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      res.writeHead(308, { location: `${BLOX_PREFIX}${search}` });
      return res.end();
    }
    if (!pathname.startsWith(BLOX_PREFIX)) return next();
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, { allow: "GET, HEAD" }, "Method not allowed");
      }
      let relative;
      try {
        relative = decodeURIComponent(pathname.slice(BLOX_PREFIX.length));
      } catch {
        return notFound(res);
      }
      if (relative === "") relative = "index.html";
      if (relative === "epoxy.mjs") return (await serveFile(req, res, epoxy)) || notFound(res);
      if (HOST_FILES.has(relative)) return (await serveFile(req, res, resolve(host, relative))) || notFound(res);
      // engine-relay/ and engine-auto/ are the same engine with Potassium's gameplay relay
      // (webblox/relay.js) in front of WebClient.js: always relayed, or relayed first and
      // direct only when the relay fails. The Roblox page uses engine-auto/.
      // engine-<mode>~<relay>/ also names a relay server (Settings > Roblox), as the base64url of its
      // /blox-relay address: the engine's worker threads can't read the page's storage.
      const match = /^engine-(relay|auto)(?:~([A-Za-z0-9_-]{1,700}))?\//.exec(relative);
      const mode = match?.[1];
      const server = match?.[2] ? relayServer(match[2]) : null;
      if (match?.[2] && !server) return notFound(res);
      if (!mode && !relative.startsWith("engine/")) return notFound(res);
      const enginePath = relative.slice(match ? match[0].length : "engine/".length);
      if (mode && enginePath === "WebClient.js") return (await serveWithRelay(req, res, resolve(engine, "WebClient.js"), mode, server)) || notFound(res);
      if (!ENGINE_PATH.test(enginePath) || enginePath.split("/").some((part) => part === "." || part === "..")) return notFound(res);
      const path = resolve(engine, normalize(enginePath));
      if (!path.startsWith(`${engine}${sep}`)) return notFound(res);
      // WasmPlayer.js asks for WebClient.wasm.br and .gz before WebClient.wasm. With the
      // engine on disk, send it on to the plain name, which serveFile answers with the 36 MB
      // gzip copy, instead of relaying Roblox's .br decoded (100 MB) from the CDN each time.
      if (/\.(br|gz)$/.test(path) && (await fileInfo(path.slice(0, -3)))) return notFound(res);
      if (await serveFile(req, res, path)) return;
      return fromCdn(req, res, enginePath);
    } catch (error) {
      if (!res.headersSent) send(res, 500, { "content-type": "text/plain; charset=utf-8" }, "Server error");
      else res.destroy(error);
    }
  };
}
