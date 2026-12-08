// /gp/<host>/<path>: fetches game-provider files (catalogs, covers, games) for the
// browser when those hosts are blocked on the visitor's network. Only jsDelivr and
// GitHub's raw file host are allowed, so this is not an open proxy.
// Text files have absolute links to those hosts pointed back at this server's /gp/ so a
// game's own files load through here too.
import { Readable } from "node:stream";

export const GP_PREFIX = "/gp/";
const HOSTS = new Set(["cdn.jsdelivr.net", "data.jsdelivr.com", "raw.githubusercontent.com"]);
const ABSOLUTE = /https?:\/\/(cdn\.jsdelivr\.net|data\.jsdelivr\.com|raw\.githubusercontent\.com)\//gi;
const TEXT = /^(text\/|application\/(javascript|x-javascript|json|xml|xhtml\+xml)|image\/svg\+xml)/i;
const MAX_REWRITE = 20 * 1024 * 1024;
const PASS = ["content-type", "cache-control", "etag", "last-modified", "expires"];

export async function handleGp(req, res, next) {
  if (!req.url.startsWith(GP_PREFIX)) return next();
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    return res.end();
  }
  const rest = req.url.slice(GP_PREFIX.length);
  const host = rest.split(/[/?#]/, 1)[0].toLowerCase();
  if (!HOSTS.has(host)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  let upstream;
  try {
    upstream = await fetch(`https://${rest}`, {
      method: req.method,
      redirect: "follow",
      signal: abort.signal,
      headers: { "user-agent": "Potassium", accept: req.headers.accept || "*/*" },
    });
  } catch {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("Couldn't reach " + host);
    }
    return;
  }
  const headers = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };
  for (const name of PASS) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  const type = upstream.headers.get("content-type") || "";
  const size = Number(upstream.headers.get("content-length") || 0);
  if (req.method === "HEAD" || !upstream.body) {
    res.writeHead(upstream.status, headers);
    return res.end();
  }
  if (TEXT.test(type) && size <= MAX_REWRITE) {
    const text = await upstream.text();
    // Absolute links back to this server: games run in blob: pages, where "/gp/…" wouldn't resolve.
    const proto = String(req.headers["x-forwarded-proto"] || (req.socket.encrypted ? "https" : "http")).split(",")[0].trim();
    const self = `${proto}://${req.headers.host}${GP_PREFIX}`;
    const body = Buffer.from(text.replace(ABSOLUTE, (_, h) => `${self}${h.toLowerCase()}/`));
    headers["content-length"] = String(body.length);
    delete headers.etag;
    res.writeHead(upstream.status, headers);
    return res.end(body);
  }
  res.writeHead(upstream.status, headers);
  Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
}
