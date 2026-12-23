// /mx/: the Music tab's server side, so search, artwork and lyrics load even when
// those services are blocked on the visitor's network.
//
//   /mx/<host>/<path>     only the catalog and lyrics hosts listed below
//   /mx/yt?q=<artist song>&d=<seconds>
//                         the song's YouTube videos, best match first, for YouTube's own player.
//                         Found with YouTube's Data API: set YOUTUBE_API_KEY on the server, and
//                         YOUTUBE_API_KEY_1, YOUTUBE_API_KEY_2 and so on to add more. When one has
//                         used up its day, the next takes over. Google's free quota is 10,000 units
//                         a day per project and a lookup costs 101, so about 100 different songs a
//                         day for each project; each answer is kept in memory.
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

// Charts, mixes and artists' songs are the same for every visitor, and one home page asks for nine
// lists, while Deezer allows this server 50 requests per 5 seconds: keep each one for half an hour.
const KEEP = 30 * 60 * 1000;
const lists = new Map(); // address -> { at, text: a promise }
async function deezerList(res, url) {
  let list = lists.get(url);
  if (!list || Date.now() - list.at > KEEP) {
    list = { at: Date.now(), text: fetch(url, { headers: { "user-agent": USER_AGENT } }).then((r) => r.text()) };
    lists.set(url, list);
    if (lists.size > 300) lists.delete(lists.keys().next().value);
  }
  let text = "";
  try {
    text = await list.text;
    if (!Array.isArray(JSON.parse(text).data)) throw new Error("no list");
  } catch {
    if (lists.get(url) === list) lists.delete(url); // a refusal isn't kept
    if (!text) return fail(res, 502, "Couldn't reach the music service");
  }
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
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

// The keys set on the server as [name, key]: YOUTUBE_API_KEY first, then the numbered ones in order.
export function apiKeys(env = process.env) {
  const number = (name) => Number(name.slice("YOUTUBE_API_KEY_".length));
  return Object.entries(env)
    .map(([name, key]) => [name, (key ?? "").trim()])
    .filter(([name, key]) => /^YOUTUBE_API_KEY(_\d+)?$/.test(name) && key)
    .sort(([a], [b]) => number(a) - number(b));
}

const usedUp = new Map(); // key -> the day its quota ran out
// Quotas start again at midnight Pacific time.
const quotaDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

// One YouTube Data API request, with the first key that still works today.
async function youtubeApi(path, query) {
  let problem = null;
  for (const [name, key] of apiKeys()) {
    if (usedUp.get(key) === quotaDay()) continue;
    const r = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...query, key })}`);
    const body = await r.json().catch(() => ({}));
    if (r.ok) return body.items || [];
    const message = body?.error?.message || `HTTP ${r.status}`;
    const reason = body?.error?.errors?.[0]?.reason || "";
    console.warn(`${name}: ${message}`);
    if (/^(quota|dailyLimit)Exceeded$/.test(reason) || /per day/i.test(message)) usedUp.set(key, quotaDay());
    // a wrong key, the API not turned on, or too many lookups this minute: worth a try with the next key
    else problem ??= Object.assign(new Error(message), { reason });
  }
  throw problem ?? Object.assign(new Error("No quota left"), { reason: "quotaExceeded" });
}

const ytCache = new Map(); // "query|seconds" -> video ids
async function youtube(res, params) {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": status === 200 ? "public, max-age=86400" : "no-store" });
    res.end(JSON.stringify(body));
  };
  const q = (params.get("q") || "").trim().slice(0, 200);
  const length = Math.round(Number(params.get("d")) || 0);
  if (!q) return send(400, { error: "No song given." });
  if (!apiKeys().length) return send(503, { error: "Songs can't play yet: the site owner needs to add a YouTube API key." });
  const cacheKey = `${q.toLowerCase()}|${length}`;
  if (ytCache.has(cacheKey)) return send(200, { ids: ytCache.get(cacheKey) });
  try {
    const found = await youtubeApi("search", { part: "id", type: "video", videoEmbeddable: "true", videoSyndicated: "true", maxResults: "10", q });
    const ids = found.map((item) => item.id?.videoId).filter(Boolean);
    const seconds = new Map();
    if (ids.length && length) {
      for (const v of await youtubeApi("videos", { part: "contentDetails", id: ids.join(",") })) seconds.set(v.id, isoSeconds(v.contentDetails?.duration));
    }
    const best = bestFirst(ids, seconds, length);
    ytCache.set(cacheKey, best);
    if (ytCache.size > 5000) ytCache.delete(ytCache.keys().next().value);
    return send(200, { ids: best });
  } catch (e) {
    if (/^(user)?rateLimitExceeded$/i.test(e.reason)) return send(503, { error: "Too many new songs at once. Try again in a minute." });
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
  if (/^api\.deezer\.com\/(chart\/\d+\/tracks|artist\/\d+\/(radio|top))(\?limit=\d+)?$/.test(rest)) return deezerList(res, `https://${rest}`);
  return pipeUpstream(req, res, `https://${rest}`);
}
