// node --test: what chat.js accepts from visitors
import test from "node:test";
import assert from "node:assert/strict";
import { cleanName, cleanText } from "./chat.js";

test("cleanName", () => {
  assert.equal(cleanName("  Sam   B "), "Sam B");
  assert.equal(cleanName("ｓａｍ"), "sam"); // full-width letters become plain ones
  assert.equal(cleanName("José_99"), "José_99");
  assert.equal(cleanName("a"), null);
  assert.equal(cleanName("x".repeat(21)), null);
  assert.equal(cleanName("<b>hi</b>"), null);
  assert.equal(cleanName({ toString: 1 }), null);
  assert.equal(cleanName(undefined), null);
});

test("cleanText", () => {
  assert.equal(cleanText(" hello \n world "), "hello   world"); // one line: the line break becomes a space
  assert.equal(cleanText("abc\u202edef"), "abc def");
  assert.equal(cleanText("   "), null);
  assert.equal(cleanText("x".repeat(501)), null);
  assert.equal(cleanText("x".repeat(500)).length, 500);
  assert.equal(cleanText(["hi"]), null);
});
