// node --test: the YouTube match ordering in mx.js
import test from "node:test";
import assert from "node:assert/strict";
import { isoSeconds, bestFirst } from "./mx.js";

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
