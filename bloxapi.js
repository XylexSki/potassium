// /blox-api/: the Roblox tab's game lists, fetched here so they and their icons show
// even on networks that block roblox.com and rbxcdn.com (school Chromebooks).
//
//   /blox-api/home      {hero, rows: [{id, title, games: [{name, placeId, universeId, playing, liked, icon}]}]}
//                       The Quick join games (QUICK) plus Roblox's own Top Trending and
//                       Up-and-Coming charts. Built at most every 5 minutes.
//   /blox-api/games?ids=…    {<universe id>: {icon, liked}}, for the games a search found
//   /blox-api/popular?q=…    {games}: the games in Roblox's charts with these words in their name,
//                            for when Roblox's own search has no more to give
//   /blox-api/img?u=…   an icon or banner from Roblox's image CDN, and nothing else
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

export const BLOX_API_PREFIX = "/blox-api/";
// The Quick join row, in this order: each game's roblox.com link. The name shown is the
// one in the link; the icon, player count and likes are Roblox's for that place.
export const QUICK = [
  "https://www.roblox.com/games/1537690962/Bee-Swarm-Simulator",
  "https://www.roblox.com/games/80681221431821/Practical-Basketball",
  "https://www.roblox.com/games/6872265039/BedWars",
  "https://www.roblox.com/games/125668991074299/Build-an-AI",
  "https://www.roblox.com/games/73956553001240/Volleyball-Legends",
];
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

// A game from one of Roblox's charts.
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

// A Quick join game from its link: /games/<place id>/<Name-With-Dashes>
export function fromLink(link) {
  const [, placeId, slug] = /\/games\/(\d+)\/([^/?#]+)/.exec(link);
  return { name: decodeURIComponent(slug).replace(/-/g, " "), universeId: null, placeId, playing: null, liked: null };
}

// Place -> universe never changes, so each is asked once per server start, one at a time
// (Roblox turns down bursts).
const universeOf = new Map();
async function quickGames() {
  const games = QUICK.map(fromLink);
  for (const game of games) {
    if (!universeOf.has(game.placeId)) {
      const body = await robloxJson(`https://apis.roblox.com/universes/v1/places/${game.placeId}/universe`).catch(() => null);
      if (body?.universeId) universeOf.set(game.placeId, Number(body.universeId));
    }
    game.universeId = universeOf.get(game.placeId) ?? null;
  }
  return games;
}

// Roblox image addresses become addresses on this server; anything else is dropped.
export function proxied(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && IMAGE_HOST.test(parsed.hostname)) return `${BLOX_API_PREFIX}img?u=${encodeURIComponent(parsed.href)}`;
  } catch {}
  return null;
}

// One lookup per 50 IDs (Roblox turns down more for some of these), as a Map of id -> value.
async function byId(ids, url, entry) {
  const parts = [];
  for (let i = 0; i < ids.length; i += 50) parts.push(ids.slice(i, i + 50).join(","));
  const bodies = await Promise.all(parts.map((part) => robloxJson(url(part)).catch(() => ({ data: [] }))));
  return new Map(bodies.flatMap((body) => (body.data ?? []).map(entry).filter(Boolean)));
}

const iconsOf = (ids) =>
  byId(ids, (part) => `https://thumbnails.roblox.com/v1/games/icons?universeIds=${part}&size=256x256&format=Webp&isCircular=false`, (icon) =>
    icon.state === "Completed" ? [icon.targetId, proxied(icon.imageUrl)] : null,
  );
const votesOf = (ids) =>
  byId(ids, (part) => `https://games.roblox.com/v1/games/votes?universeIds=${part}`, (vote) => [vote.id, likedPercent(vote.upVotes, vote.downVotes)]);

// Icons and likes by universe ID, each kept as long as the game lists are. One that came back
// incomplete is asked for again after RETRY_MS.
const details = new Map();
export async function detailsOf(ids) {
  const now = Date.now();
  const missing = ids.filter((id) => !(details.get(id)?.until > now));
  if (missing.length) {
    const [icons, votes] = await Promise.all([iconsOf(missing), votesOf(missing)]);
    for (const id of missing) {
      const complete = icons.has(id) && votes.has(id);
      details.set(id, { until: now + (complete ? KEEP_MS : RETRY_MS), icon: icons.get(id) ?? null, liked: votes.get(id) ?? null });
    }
  }
  const found = Object.fromEntries(ids.map((id) => [id, { icon: details.get(id)?.icon ?? null, liked: details.get(id)?.liked ?? null }]));
  if (details.size > 5000) details.clear();
  return found;
}

// The charts' games with every word of the search in their name, most played first.
export function matching(games, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return games
    .filter((game) => words.every((word) => game.name.toLowerCase().includes(word)))
    .sort((a, b) => (b.playing ?? 0) - (a.playing ?? 0));
}

export async function buildHome() {
  const [sorts, quick] = await Promise.all([
    robloxJson(`https://apis.roblox.com/explore-api/v1/get-sorts?sessionId=${randomUUID()}&device=computer&country=all`).then((body) => body.sorts ?? [], () => []),
    quickGames(),
  ]);
  const rows = [{ id: "quick", title: "Quick join", games: quick }];
  for (const id of CHARTS) {
    const sort = sorts.find((s) => s.sortId === id && Array.isArray(s.games));
    if (sort) rows.push({ id, title: sort.sortDisplayName || id, games: sort.games.filter(playable).slice(0, PER_ROW).map(toGame) });
  }
  const games = rows.flatMap((row) => row.games);
  const known = (list) => [...new Set(list.map((game) => game.universeId).filter(Boolean))];
  const charted = rows.slice(1).flatMap((row) => row.games);
  const [icons, quickIcons, playing, votes] = await Promise.all([
    iconsOf(known(charted)),
    byId(quick.map((game) => game.placeId), (part) => `https://thumbnails.roblox.com/v1/places/gameicons?placeIds=${part}&size=256x256&format=Webp&isCircular=false`, (icon) =>
      icon.state === "Completed" ? [String(icon.targetId), proxied(icon.imageUrl)] : null,
    ),
    byId(known(quick), (part) => `https://games.roblox.com/v1/games?universeIds=${part}`, (game) => [game.id, game.playing]),
    votesOf(known(games.filter((game) => game.liked === null))),
  ]);
  for (const game of charted) game.icon = icons.get(game.universeId) ?? null;
  for (const game of quick) {
    game.icon = quickIcons.get(game.placeId) ?? null;
    game.playing = Number.isFinite(playing.get(game.universeId)) ? playing.get(game.universeId) : null;
  }
  for (const game of games) if (game.liked === null) game.liked = votes.get(game.universeId) ?? null;
  // Names alone mean Roblox didn't answer: report it rather than keep a bare list for 5 minutes.
  if (!games.some((game) => game.icon)) throw new Error("Roblox sent no games");

  // The banner: Top Trending's first game, else the first game there is.
  const top = rows.find((row) => row.id === "top-trending")?.games[0] ?? games[0];
  const banner = !top.universeId ? null : await robloxJson(
    `https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${top.universeId}&countPerUniverse=1&defaults=true&size=768x432&format=Webp&isCircular=false`,
  ).then((body) => proxied(body.data?.[0]?.thumbnails?.find((thumb) => thumb.state === "Completed")?.imageUrl), () => null);
  // Every chart's games, once each, for /blox-api/popular.
  const charts = [...new Map(sorts.flatMap((sort) => sort.games ?? []).filter(playable).map((raw) => [raw.universeId, toGame(raw)])).values()];
  return { hero: { ...top, banner: banner ?? top.icon }, rows: rows.filter((row) => row.games.length), charts };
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
  const keep = () => res.set("cache-control", "public, max-age=60");
  if (!["home", "games", "popular"].includes(what)) return fail(res, 404, "Not found");
  const ids = String(req.query.ids ?? "");
  if (what === "games" && !/^[1-9]\d{0,14}(,[1-9]\d{0,14}){0,199}$/.test(ids)) return fail(res, 400, "Bad game IDs");
  try {
    if (what === "games") return keep().json(await detailsOf(ids.split(",").map(Number)));
    const { charts, ...home } = await getHome();
    if (what === "home") return keep().json(home);
    const games = matching(charts, String(req.query.q ?? "").slice(0, 100)).slice(0, 100);
    const more = await detailsOf(games.map((game) => game.universeId));
    keep().json({ games: games.map((game) => ({ ...game, icon: more[game.universeId].icon, liked: game.liked ?? more[game.universeId].liked })) });
  } catch {
    fail(res, 502, "Roblox didn't send the game list just now.");
  }
}
