// node --test: the YouTube match ordering, the API keys and the kept Deezer lists in mx.js
import test from "node:test";
import assert from "node:assert/strict";
import { apiKeys, bestFirst, handleMx, isoSeconds } from "./mx.js";

test("isoSeconds", () => {
  assert.equal(isoSeconds("PT3M20S"), 200);
  assert.equal(isoSeconds("PT1H2S"), 3602);
  assert.equal(isoSeconds("PT45S"), 45);
  assert.equal(isoSeconds("P1D"), -1);
  assert.equal(isoSeconds(undefined), -1);
});

test("bestFirst puts videos as long as the song first, keeping YouTube's order otherwise", () => {
  const secs = new Map([["mv", 262], ["audio", 201], ["live", 240], ["lyric", 199]]);
  assert.deepEqual(bestFirst(["mv", "audio", "live", "lyric", "x"], secs, 200), ["audio", "lyric", "mv", "live", "x"]);
  assert.deepEqual(bestFirst(["mv", "audio"], new Map(), 200), ["mv", "audio"]);
  assert.deepEqual(bestFirst(["mv", "audio"], secs, 0), ["mv", "audio"]);
});

test("apiKeys: the plain name first, then the numbered ones in order, without empty ones", () => {
  const env = { YOUTUBE_API_KEY_10: "k10", YOUTUBE_API_KEY_2: " k2 ", YOUTUBE_API_KEY_3: "", YOUTUBE_API_KEY: "k0", YOUTUBE_API_KEY_1: "k1", YOUTUBE_API_KEYS: "no", MY_YOUTUBE_API_KEY_4: "no" };
  assert.deepEqual(apiKeys(env).map(([, key]) => key), ["k0", "k1", "k2", "k10"]);
  assert.deepEqual(apiKeys({}), []);
});

test("a key that used up its day hands over to the next one", async (t) => {
  const keys = { YOUTUBE_API_KEY_1: "one", YOUTUBE_API_KEY_2: "two", YOUTUBE_API_KEY_3: "three" };
  Object.assign(process.env, keys);
  t.after(() => Object.keys(keys).forEach((name) => delete process.env[name]));
  t.mock.method(console, "warn", () => {});
  let refusals = {}; // key -> [reason, message], as Google answers for it
  let asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname, searchParams } = new URL(url);
    const key = searchParams.get("key");
    asked.push(`${pathname.split("/").pop()} ${key}`);
    if (refusals[key]) return Response.json({ error: { message: refusals[key][1], errors: [{ reason: refusals[key][0] }] } }, { status: 403 });
    return Response.json({ items: pathname.endsWith("search") ? [{ id: { videoId: "abc" } }] : [{ id: "abc", contentDetails: { duration: "PT3M" } }] });
  });
  const lookup = async (song) => {
    asked = [];
    let status, body;
    await handleMx({ url: `/mx/yt?q=${song}&d=180`, method: "GET" }, { writeHead: (code) => (status = code), end: (text) => (body = JSON.parse(text)) });
    return { status, ...body };
  };
  const quota = ["quotaExceeded", "You have exceeded your quota."];

  assert.deepEqual(await lookup("a"), { status: 200, ids: ["abc"] });
  assert.deepEqual(asked, ["search one", "videos one"]);

  // Runs out: the same lookup goes on with the next key, and later ones don't ask the first again.
  refusals = { one: quota };
  assert.equal((await lookup("b")).status, 200);
  assert.deepEqual(asked, ["search one", "search two", "videos two"]);
  assert.equal((await lookup("c")).status, 200);
  assert.deepEqual(asked, ["search two", "videos two"]);

  // A limit per minute or a wrong key passes the request on, but the key is tried again next time.
  refusals = { one: quota, two: ["rateLimitExceeded", "Too many requests per minute."] };
  assert.equal((await lookup("d")).status, 200);
  assert.deepEqual(asked, ["search two", "search three", "videos two", "videos three"]);
  refusals = { one: quota };
  await lookup("e");
  assert.deepEqual(asked, ["search two", "videos two"]);

  // All used up: says so, and a song looked up before still answers.
  refusals = { one: quota, two: ["rateLimitExceeded", "Quota exceeded for limit 'Search Queries per day'."], three: quota };
  assert.match((await lookup("f")).error, /used up/);
  assert.deepEqual(asked, ["search two", "search three"]);
  assert.equal((await lookup("a")).status, 200);
  assert.match((await lookup("g")).error, /used up/);
  assert.deepEqual(asked, []);

  // The next day every key works again.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 3600 * 1000 });
  refusals = {};
  await lookup("h");
  assert.deepEqual(asked, ["search one", "videos one"]);
});

test("Deezer's charts and mixes are asked for once and kept, refusals aren't", async (t) => {
  let asked = 0;
  let answer = { error: { message: "Quota limit exceeded" } };
  t.mock.method(globalThis, "fetch", async () => (asked++, Response.json(answer)));
  const get = async (path) => {
    let body;
    await handleMx({ url: `/mx/api.deezer.com/${path}`, method: "GET", headers: {} }, { writeHead() {}, end: (text) => (body = JSON.parse(text)) });
    return body;
  };
  assert.deepEqual(await get("chart/116/tracks?limit=50"), answer);
  answer = { data: [{ id: 1 }] };
  const both = await Promise.all([get("chart/116/tracks?limit=50"), get("chart/116/tracks?limit=50")]);
  assert.deepEqual(both, [answer, answer]);
  assert.deepEqual(await get("chart/116/tracks?limit=50"), answer);
  assert.equal(asked, 2);
  await get("artist/13/radio");
  assert.equal(asked, 3);
});
