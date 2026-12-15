// /mx/: the Music tab's server side, so search, artwork and lyrics load even when
// those services are blocked on the visitor's network.
//
//   /mx/<host>/<path>     only the catalog and lyrics hosts listed below
//   /mx/yt?q=<artist song>&d=<seconds>
//                         the song's YouTube videos, best match first, for YouTube's own player.
//                         Found with YouTube's Data API: set YOUTUBE_API_KEY on the server.
//                         Google's free quota is 10,000 units a day and a lookup costs 101,
//                         so about 100 different songs a day; each answer is kept in memory.
import { Readable } from "node:stream";

export const MX_PREFIX = "/mx/";
const HOSTS = [
  /^api\.deezer\.com$/i, // songs, charts, artists
  /^(e-)?cdns?-images\.dzcdn\.net$/i, // cover art and artist pictures
  /^lrclib\.net$/i, // lyrics
];
const PASS = ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"];
const USER_AGENT = "Potassium music tab (self-hosted)";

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

// "PT3M20S" -> 200
export function isoSeconds(text) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(text || "");
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : -1;
}

// Videos as long as the song itself (its official audio) first, so synced lyrics line up;
// music videos with intros after. Otherwise YouTube's order.
export function bestFirst(ids, seconds, length) {
  const near = (id) => length > 0 && Math.abs((seconds.get(id) ?? -1e9) - length) <= 3;
  return [...ids.filter(near), ...ids.filter((id) => !near(id))];
}

const ytCache = new Map(); // "query|seconds" -> video ids
async function youtube(res, params) {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": status === 200 ? "public, max-age=86400" : "no-store" });
    res.end(JSON.stringify(body));
  };
  const key = process.env.YOUTUBE_API_KEY;
  const q = (params.get("q") || "").trim().slice(0, 200);
  const length = Math.round(Number(params.get("d")) || 0);
  if (!q) return send(400, { error: "No song given." });
  if (!key) return send(503, { error: "Songs can't play yet: the site owner needs to add a YouTube API key." });
  const cacheKey = `${q.toLowerCase()}|${length}`;
  if (ytCache.has(cacheKey)) return send(200, { ids: ytCache.get(cacheKey) });
  const api = async (path, query) => {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...query, key })}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(body?.error?.message || `HTTP ${r.status}`), { reason: body?.error?.errors?.[0]?.reason || "" });
    return body.items || [];
  };
  try {
    const found = await api("search", { part: "id", type: "video", videoEmbeddable: "true", videoSyndicated: "true", maxResults: "10", q });
    const ids = found.map((item) => item.id?.videoId).filter(Boolean);
    const seconds = new Map();
    if (ids.length && length) {
      for (const v of await api("videos", { part: "contentDetails", id: ids.join(",") })) seconds.set(v.id, isoSeconds(v.contentDetails?.duration));
    }
    const best = bestFirst(ids, seconds, length);
    ytCache.set(cacheKey, best);
    if (ytCache.size > 5000) ytCache.delete(ytCache.keys().next().value);
    return send(200, { ids: best });
  } catch (e) {
    if (/quota|limitExceeded/i.test(e.reason)) return send(503, { error: "Today's free YouTube lookups are used up. Try again tomorrow." });
    // a wrong key or the API not turned on: YouTube's own words tell the owner what to fix
    if (e.reason !== undefined) return send(503, { error: `YouTube: ${e.message}` });
    return send(502, { error: "Couldn't reach YouTube right now." });
  }
}

export async function handleMx(req, res, next) {
  if (!req.url.startsWith(MX_PREFIX)) return next();
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    return res.end();
  }
  const rest = req.url.slice(MX_PREFIX.length);
  if (rest.startsWith("yt?")) return youtube(res, new URLSearchParams(rest.slice(3)));
  const host = rest.split(/[/?#]/, 1)[0];
  if (!HOSTS.some((pattern) => pattern.test(host))) return fail(res, 404, "Not found");
  return pipeUpstream(req, res, `https://${rest}`);
}
