// node --test: the Roblox tab's game lists (bloxapi.js), with Roblox's answers faked
import test from "node:test";
import assert from "node:assert/strict";
import { buildHome, detailsOf, fromLink, matching, proxied, toGame, QUICK } from "./bloxapi.js";

const game = (id, name, extra = {}) => ({ universeId: id, rootPlaceId: id * 10, name, playerCount: id * 1000, ...extra });

test("fromLink reads the place ID and the name from a game link", () => {
  assert.deepEqual(fromLink("https://www.roblox.com/games/125668991074299/Build-an-AI"), { name: "Build an AI", universeId: null, placeId: "125668991074299", playing: null, liked: null });
  assert.deepEqual(QUICK.map((link) => fromLink(link).name), ["Bee Swarm Simulator", "Practical Basketball", "BedWars", "Build an AI", "Volleyball Legends"]);
});

test("toGame counts likes and keeps place IDs as text", () => {
  assert.deepEqual(toGame(game(7, "G", { totalUpVotes: 96, totalDownVotes: 4 })), { name: "G", universeId: 7, placeId: "70", playing: 7000, liked: 96 });
  assert.equal(toGame(game(7, "G")).liked, null);
});

test("proxied only passes Roblox's image CDN", () => {
  assert.equal(proxied("https://tr.rbxcdn.com/abc/256/256/Image/Webp"), "/blox-api/img?u=https%3A%2F%2Ftr.rbxcdn.com%2Fabc%2F256%2F256%2FImage%2FWebp");
  assert.equal(proxied("https://evil.example/tr.rbxcdn.com"), null);
  assert.equal(proxied("http://tr.rbxcdn.com/x"), null);
  assert.equal(proxied(undefined), null);
});

test("buildHome puts the Quick join links first, then Roblox's charts, with icons, players, likes and a banner", async (t) => {
  const asked = [];
  const places = QUICK.map((link) => fromLink(link).placeId);
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    asked.push(u.pathname);
    const ids = () => (u.searchParams.get("universeIds") || u.searchParams.get("placeIds")).split(",");
    let body;
    const place = /^\/universes\/v1\/places\/(\d+)\/universe$/.exec(u.pathname);
    if (place) {
      if (place[1] === places[3]) return new Response("busy", { status: 429 }); // Build an AI: no universe this time
      body = { universeId: 500 + places.indexOf(place[1]) };
    } else if (u.pathname.endsWith("/get-sorts")) {
      body = {
        sorts: [
          { sortId: "filters_v5", contentType: "Filters" },
          { sortId: "top-trending", sortDisplayName: "Top Trending", games: [game(1, "Trend A", { totalUpVotes: 3, totalDownVotes: 1 }), game(2, "Ad", { isSponsored: true })] },
          { sortId: "up-and-coming", sortDisplayName: "Up-and-Coming", games: [game(3, "New B", { totalUpVotes: 1, totalDownVotes: 1 })] },
        ],
      };
    } else if (u.pathname.endsWith("/games/icons")) {
      body = { data: ids().map((id) => ({ targetId: Number(id), state: id === "3" ? "Pending" : "Completed", imageUrl: `https://tr.rbxcdn.com/icon${id}` })) };
    } else if (u.pathname.endsWith("/places/gameicons")) {
      body = { data: ids().map((id) => ({ targetId: Number(id), state: "Completed", imageUrl: `https://tr.rbxcdn.com/place${id}` })) };
    } else if (u.pathname === "/v1/games") {
      body = { data: ids().map((id) => ({ id: Number(id), playing: Number(id) * 2 })) };
    } else if (u.pathname.endsWith("/games/votes")) {
      body = { data: ids().map((id) => ({ id: Number(id), upVotes: 1, downVotes: 3 })) };
    } else if (u.pathname.endsWith("/multiget/thumbnails")) {
      body = { data: [{ universeId: 1, thumbnails: [{ state: "Completed", imageUrl: "https://tr.rbxcdn.com/banner1" }] }] };
    } else return new Response("no", { status: 404 });
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });

  const home = await buildHome();
  assert.deepEqual(home.rows.map((row) => row.title), ["Quick join", "Top Trending", "Up-and-Coming"]);
  const quick = home.rows[0].games;
  assert.deepEqual(quick.map((g) => g.name), ["Bee Swarm Simulator", "Practical Basketball", "BedWars", "Build an AI", "Volleyball Legends"]);
  assert.deepEqual(quick.map((g) => g.placeId), places);
  assert.equal(quick[0].icon, proxied(`https://tr.rbxcdn.com/place${places[0]}`)); // icons by the links' place IDs
  assert.equal(quick[0].playing, 1000);
  assert.equal(quick[0].liked, 25);
  assert.deepEqual([quick[3].icon, quick[3].playing, quick[3].liked], [proxied(`https://tr.rbxcdn.com/place${places[3]}`), null, null]); // still shown
  assert.deepEqual(home.rows[1].games.map((g) => g.name), ["Trend A"]); // the ad is left out
  assert.equal(home.rows[1].games[0].icon, proxied("https://tr.rbxcdn.com/icon1"));
  assert.equal(home.rows[2].games[0].icon, null); // icon not ready yet
  assert.deepEqual(home.charts.map((g) => g.name), ["Trend A", "New B"]);
  assert.equal(home.hero.name, "Trend A");
  assert.equal(home.hero.banner, proxied("https://tr.rbxcdn.com/banner1"));
  assert.equal(asked.filter((p) => p.endsWith("/games/votes")).length, 1);
  assert.equal(asked.some((p) => p.includes("omni-search")), false);
});

test("buildHome fails when Roblox sends nothing", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
  await assert.rejects(buildHome(), /no games/);
});

test("matching finds every word in any order, most played first", () => {
  const games = [game(1, "Tower of Hell"), game(3, "HELL'S Tower"), game(2, "Tower Defense")].map(toGame);
  assert.deepEqual(matching(games, " hell  TOWER ").map((g) => g.universeId), [3, 1]);
  assert.deepEqual(matching(games, "nothing"), []);
});

test("detailsOf brings icons and likes, and asks Roblox once while they're fresh", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    const ids = u.searchParams.get("universeIds").split(",").map(Number);
    asked.push(`${u.pathname} ${ids.length}`);
    if (u.pathname.endsWith("/votes")) return Response.json({ data: ids.map((id) => ({ id, upVotes: 9, downVotes: 1 })) });
    return Response.json({ data: ids.map((id) => ({ targetId: id, state: "Completed", imageUrl: `https://tr.rbxcdn.com/i${id}` })) });
  });
  const ids = Array.from({ length: 60 }, (_, i) => 9000 + i);
  const found = await detailsOf(ids);
  assert.deepEqual(found[9001], { icon: proxied("https://tr.rbxcdn.com/i9001"), liked: 90 });
  assert.equal(Object.keys(found).length, 60);
  assert.deepEqual(asked.sort(), ["/v1/games/icons 10", "/v1/games/icons 50", "/v1/games/votes 10", "/v1/games/votes 50"]);
  await detailsOf(ids);
  assert.equal(asked.length, 4);
});

test("detailsOf still answers when Roblox doesn't", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("busy", { status: 429 }));
  assert.deepEqual(await detailsOf([77]), { 77: { icon: null, liked: null } });
});
