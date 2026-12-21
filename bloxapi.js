// /blox-api/: the Roblox tab's game lists, fetched here so they and their icons show
// even on networks that block roblox.com and rbxcdn.com (school Chromebooks).
//
//   /blox-api/home      {hero, rows: [{id, title, games: [{name, placeId, universeId, playing, liked, icon}]}]}
//                       The Quick join games (QUICK) plus Roblox's own Top Trending and
//                       Up-and-Coming charts. Built at most every 5 minutes.
//   /blox-api/img?u=…   an icon or banner from Roblox's image CDN, and nothing else
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

export const BLOX_API_PREFIX = "/blox-api/";
// The Quick join row, in this order. Each name is looked up with Roblox's search and the
// top game it finds is used, so to add a game, add its name.
export const QUICK = ["Practical Basketball", "Bee Swarm Simulator", "Bubble Gum Simulator", "BedWars", "Build an AI"];
const CHARTS = ["top-trending", "up-and-coming"];
const PER_ROW = 21;
const KEEP_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;
const IMAGE_HOST = /^t[r0-9]\.rbxcdn\.com$/i;

function fail(res, status, text) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

async function robloxJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

export function likedPercent(up, down) {
  const total = Number(up) + Number(down);
  return total > 0 ? Math.round((100 * Number(up)) / total) : null;
}

// A game from a chart or a search result.
export function toGame(raw) {
  return {
    name: String(raw.name ?? ""),
    universeId: Number(raw.universeId),
    placeId: String(raw.rootPlaceId),
    playing: Number.isFinite(raw.playerCount) ? raw.playerCount : null,
    liked: likedPercent(raw.totalUpVotes, raw.totalDownVotes),
  };
}

const playable = (game) => game && game.rootPlaceId && game.universeId && !game.isSponsored;

// Roblox's first game for a search, skipping ads.
export function pickGame(search) {
  return (
    (search?.searchResults ?? [])
      .filter((group) => group.contentGroupType === "Game")
      .flatMap((group) => group.contents ?? [])
      .find(playable) ?? null
  );
}

// Roblox image addresses become addresses on this server; anything else is dropped.
export function proxied(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && IMAGE_HOST.test(parsed.hostname)) return `${BLOX_API_PREFIX}img?u=${encodeURIComponent(parsed.href)}`;
  } catch {}
  return null;
}

// One lookup per 100 IDs (Roblox's limit), as a Map of id -> value.
async function byId(ids, url, entry) {
  const parts = [];
  for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100).join(","));
  const bodies = await Promise.all(parts.map((part) => robloxJson(url(part)).catch(() => ({ data: [] }))));
  return new Map(bodies.flatMap((body) => (body.data ?? []).map(entry).filter(Boolean)));
}

export async function buildHome() {
  const session = randomUUID();
  const search = (name) =>
    robloxJson(`https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(name)}&sessionId=${session}&pageType=all`).then(pickGame, () => null);
  const [sorts, quick] = await Promise.all([
    robloxJson(`https://apis.roblox.com/explore-api/v1/get-sorts?sessionId=${session}&device=computer&country=all`).then((body) => body.sorts ?? [], () => []),
    Promise.all(QUICK.map(search)),
  ]);
  const rows = [{ id: "quick", title: "Quick join", games: quick.filter(Boolean).map(toGame) }];
  for (const id of CHARTS) {
    const sort = sorts.find((s) => s.sortId === id && Array.isArray(s.games));
    if (sort) rows.push({ id, title: sort.sortDisplayName || id, games: sort.games.filter(playable).slice(0, PER_ROW).map(toGame) });
  }
  const games = rows.flatMap((row) => row.games);
  if (!games.length) throw new Error("Roblox sent no games");

  const ids = [...new Set(games.map((game) => game.universeId))];
  const noVotes = [...new Set(games.filter((game) => game.liked === null).map((game) => game.universeId))];
  const [icons, votes] = await Promise.all([
    byId(ids, (part) => `https://thumbnails.roblox.com/v1/games/icons?universeIds=${part}&size=256x256&format=Webp&isCircular=false`, (icon) =>
      icon.state === "Completed" ? [icon.targetId, proxied(icon.imageUrl)] : null,
    ),
    byId(noVotes, (part) => `https://games.roblox.com/v1/games/votes?universeIds=${part}`, (vote) => [vote.id, likedPercent(vote.upVotes, vote.downVotes)]),
  ]);
  for (const game of games) {
    game.icon = icons.get(game.universeId) ?? null;
    if (game.liked === null) game.liked = votes.get(game.universeId) ?? null;
  }

  // The banner: Top Trending's first game, else the first game there is.
  const top = rows.find((row) => row.id === "top-trending")?.games[0] ?? games[0];
  const banner = await robloxJson(
    `https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${top.universeId}&countPerUniverse=1&defaults=true&size=768x432&format=Webp&isCircular=false`,
  ).then((body) => proxied(body.data?.[0]?.thumbnails?.find((thumb) => thumb.state === "Completed")?.imageUrl), () => null);
  return { hero: { ...top, banner: banner ?? top.icon }, rows: rows.filter((row) => row.games.length) };
}

// The last good list is kept, and served again while Roblox doesn't answer.
let last = null;
let lastAt = 0;
let failedAt = 0;
let pending = null;
function getHome() {
  const now = Date.now();
  if (last && (now - lastAt < KEEP_MS || now - failedAt < RETRY_MS)) return Promise.resolve(last);
  if (!last && now - failedAt < RETRY_MS) return Promise.reject(new Error("Roblox didn't answer just now"));
  pending ??= buildHome()
    .then(
      (home) => {
        last = home;
        lastAt = Date.now();
        return home;
      },
      (error) => {
        failedAt = Date.now();
        if (last) return last;
        throw error;
      },
    )
    .finally(() => {
      pending = null;
    });
  return pending;
}

async function sendImage(res, raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fail(res, 400, "Bad image address");
  }
  if (url.protocol !== "https:" || !IMAGE_HOST.test(url.hostname)) return fail(res, 403, "Only Roblox's images");
  let upstream;
  try {
    upstream = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
  } catch {
    return fail(res, 502, "Couldn't reach Roblox's images");
  }
  const type = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !type.startsWith("image/") || !upstream.body) return fail(res, 502, "Roblox didn't send an image");
  res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=86400", "cross-origin-resource-policy": "cross-origin" });
  Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
}

export async function handleBloxApi(req, res, next) {
  if (!req.path.startsWith(BLOX_API_PREFIX)) return next();
  if (req.method !== "GET") return fail(res, 405, "Method not allowed");
  const what = req.path.slice(BLOX_API_PREFIX.length);
  if (what === "img") return sendImage(res, String(req.query.u ?? ""));
  if (what !== "home") return fail(res, 404, "Not found");
  try {
    res.set("cache-control", "public, max-age=60").json(await getHome());
  } catch {
    fail(res, 502, "Roblox didn't send the game list just now.");
  }
}
