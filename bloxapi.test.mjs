// node --test: the Roblox tab's game lists (bloxapi.js), with Roblox's answers faked
import test from "node:test";
import assert from "node:assert/strict";
import { buildHome, pickGame, proxied, toGame, QUICK } from "./bloxapi.js";

const game = (id, name, extra = {}) => ({ universeId: id, rootPlaceId: id * 10, name, playerCount: id * 1000, ...extra });

test("pickGame skips ads and non-games", () => {
  const search = {
    searchResults: [
      { contentGroupType: "User", contents: [{ name: "someone" }] },
      { contentGroupType: "Game", contents: [game(1, "Ad", { isSponsored: true }), game(2, "Real")] },
    ],
  };
  assert.equal(pickGame(search).name, "Real");
  assert.equal(pickGame({}), null);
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

test("buildHome puts Quick join first, then Roblox's charts, with icons, likes and a banner", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    asked.push(u.pathname);
    let body;
    if (u.pathname.endsWith("/omni-search")) {
      const i = QUICK.indexOf(u.searchParams.get("searchQuery"));
      body = { searchResults: [{ contentGroupType: "Game", contents: [game(100 + i, QUICK[i], i === 0 ? {} : { totalUpVotes: 9, totalDownVotes: 1 })] }] };
    } else if (u.pathname.endsWith("/get-sorts")) {
      body = {
        sorts: [
          { sortId: "filters_v5", contentType: "Filters" },
          { sortId: "top-trending", sortDisplayName: "Top Trending", games: [game(1, "Trend A", { totalUpVotes: 3, totalDownVotes: 1 }), game(2, "Ad", { isSponsored: true })] },
          { sortId: "up-and-coming", sortDisplayName: "Up-and-Coming", games: [game(3, "New B", { totalUpVotes: 1, totalDownVotes: 1 })] },
        ],
      };
    } else if (u.pathname.endsWith("/games/icons")) {
      body = { data: u.searchParams.get("universeIds").split(",").map((id) => ({ targetId: Number(id), state: id === "3" ? "Pending" : "Completed", imageUrl: `https://tr.rbxcdn.com/icon${id}` })) };
    } else if (u.pathname.endsWith("/games/votes")) {
      body = { data: u.searchParams.get("universeIds").split(",").map((id) => ({ id: Number(id), upVotes: 1, downVotes: 3 })) };
    } else if (u.pathname.endsWith("/multiget/thumbnails")) {
      body = { data: [{ universeId: 1, thumbnails: [{ state: "Completed", imageUrl: "https://tr.rbxcdn.com/banner1" }] }] };
    } else return new Response("no", { status: 404 });
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });

  const home = await buildHome();
  assert.deepEqual(home.rows.map((row) => row.title), ["Quick join", "Top Trending", "Up-and-Coming"]);
  assert.deepEqual(home.rows[0].games.map((g) => g.name), QUICK);
  assert.deepEqual(home.rows[1].games.map((g) => g.name), ["Trend A"]); // the ad is left out
  assert.equal(home.rows[0].games[0].liked, 25); // no votes in the search result: asked games/votes
  assert.equal(home.rows[0].games[1].liked, 90);
  assert.equal(home.rows[1].games[0].icon, proxied("https://tr.rbxcdn.com/icon1"));
  assert.equal(home.rows[2].games[0].icon, null); // icon not ready yet
  assert.equal(home.hero.name, "Trend A");
  assert.equal(home.hero.banner, proxied("https://tr.rbxcdn.com/banner1"));
  assert.equal(asked.filter((p) => p.endsWith("/games/votes")).length, 1);
});

test("buildHome fails when Roblox sends nothing", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
  await assert.rejects(buildHome(), /no games/);
});
