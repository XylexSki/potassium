// /mx/: the Music tab's proxy, so search, artwork, audio and lyrics load even when
// those services are blocked on the visitor's network.
//
//   /mx/<host>/<path>             only the music and lyrics hosts listed below
//   /mx/audius-art/<id>/<size>    a track's cover art, looked up through Audius' API
//   /mx/audius-user-art/<id>/<size>  an artist's profile picture, the same way
//                                 (Audius serves art from many different hosts)
//
// Audio is streamed with Range support so seeking works.
import { Readable } from "node:stream";

export const MX_PREFIX = "/mx/";
const HOSTS = [
  /^itunes\.apple\.com$/i, // song search (Apple's public search API)
  /^[a-z0-9-]+\.itunes\.apple\.com$/i, // 30-second previews
  /^[a-z0-9-]+\.mzstatic\.com$/i, // Apple artwork
  /^api\.audius\.co$/i, // full songs (search, trending, streams)
  /^lrclib\.net$/i, // lyrics
];
const PASS = ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"];
const ART_SIZES = new Set(["150x150", "480x480", "1000x1000"]);
const USER_AGENT = "Potassium music tab (self-hosted)";

// track id -> { url, at } so a page of results doesn't look each one up twice
const artCache = new Map();
const ART_TTL = 6 * 3600 * 1000;

function fail(res, status, text) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

async function pipeUpstream(req, res, url, extraHeaders = {}) {
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const headers = { "user-agent": USER_AGENT, accept: req.headers.accept || "*/*", ...extraHeaders };
  if (req.headers.range) headers.range = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(url, { method: req.method, redirect: "follow", signal: abort.signal, headers });
  } catch {
    return fail(res, 502, "Couldn't reach the music service");
  }
  const out = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };
  for (const name of PASS) {
    const value = upstream.headers.get(name);
    if (value) out[name] = value;
  }
  // Node's fetch hands over the decoded body, so a compressed length would be wrong.
  if (upstream.headers.get("content-encoding")) delete out["content-length"];
  res.writeHead(upstream.status, out);
  if (req.method === "HEAD" || !upstream.body) return res.end();
  Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
}

async function audiusArt(req, res, id, size, kind = "tracks") {
  if (!/^[A-Za-z0-9]{1,16}$/.test(id) || !ART_SIZES.has(size)) return fail(res, 404, "Not found");
  const key = `${kind}/${id}/${size}`;
  let hit = artCache.get(key);
  if (!hit || Date.now() - hit.at > ART_TTL) {
    try {
      const r = await fetch(`https://api.audius.co/v1/${kind}/${id}?app_name=potassium`, { headers: { "user-agent": USER_AGENT } });
      const data = r.ok ? (await r.json())?.data : null;
      const art = kind === "users" ? data?.profile_picture : data?.artwork;
      const url = art?.[size];
      if (typeof url !== "string" || !/^https:\/\//.test(url)) return fail(res, 404, "No artwork");
      // the same file is also kept on "mirror" hosts; try those if the first one is slow or down
      const mirrors = (Array.isArray(art.mirrors) ? art.mirrors : []).filter((m) => typeof m === "string" && /^https:\/\/[^/]+$/.test(m));
      const path = new URL(url).pathname;
      hit = { urls: [url, ...mirrors.map((m) => m + path)], at: Date.now() };
      artCache.set(key, hit);
      if (artCache.size > 2000) artCache.delete(artCache.keys().next().value);
    } catch {
      return fail(res, 502, "Couldn't reach Audius");
    }
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  for (const url of hit.urls) {
    const timer = new AbortController();
    const t = setTimeout(() => timer.abort(), 6000);
    try {
      const upstream = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "image/*" },
        signal: AbortSignal.any([abort.signal, timer.signal]),
      });
      if (!upstream.ok || !upstream.body) continue;
      const buf = Buffer.from(await upstream.arrayBuffer());
      clearTimeout(t);
      res.writeHead(200, {
        "content-type": upstream.headers.get("content-type") || "image/jpeg",
        "content-length": String(buf.length),
        "cache-control": "public, max-age=86400",
        "cross-origin-resource-policy": "cross-origin",
      });
      return res.end(req.method === "HEAD" ? undefined : buf);
    } catch {
      if (abort.signal.aborted) return;
    } finally {
      clearTimeout(t);
    }
  }
  return fail(res, 502, "Artwork unavailable");
}

export async function handleMx(req, res, next) {
  if (!req.url.startsWith(MX_PREFIX)) return next();
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    return res.end();
  }
  const rest = req.url.slice(MX_PREFIX.length);
  const art = /^audius-(user-)?art\/([^/?#]+)\/([^/?#]+)/.exec(rest);
  if (art) return audiusArt(req, res, art[2], art[3], art[1] ? "users" : "tracks");
  const host = rest.split(/[/?#]/, 1)[0];
  if (!HOSTS.some((pattern) => pattern.test(host))) return fail(res, 404, "Not found");
  return pipeUpstream(req, res, `https://${rest}`);
}
