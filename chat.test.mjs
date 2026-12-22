// node --test: what chat.js accepts from visitors, and profile pictures from sending to showing
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import express from "express";
import { WebSocket } from "ws";
import { cleanName, cleanPicture, cleanText, createChat, PICTURE_PATH } from "./chat.js";

const address = (type, bytes) => `data:image/${type};base64,${Buffer.from(bytes).toString("base64")}`;
function png(width, height) {
  const bytes = Buffer.alloc(40);
  bytes.write("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return address("png", bytes);
}
function webp(kind, fill) {
  const bytes = Buffer.alloc(40);
  bytes.write(`RIFF\0\0\0\0WEBP${kind}`, "latin1");
  fill(bytes);
  return address("webp", bytes);
}
const lossy = (width, height) => webp("VP8 ", (b) => (b.write("\x9d\x01\x2a", 23, "latin1"), b.writeUInt16LE(width, 26), b.writeUInt16LE(height, 28)));
const lossless = (width, height) => webp("VP8L", (b) => ((b[20] = 0x2f), b.writeUInt32LE((width - 1) | ((height - 1) << 14), 21)));
const extended = (width, height, flags = 0) => webp("VP8X", (b) => ((b[20] = flags), b.writeUIntLE(width - 1, 24, 3), b.writeUIntLE(height - 1, 27, 3)));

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

test("cleanPicture takes small PNG and WebP pictures only", () => {
  for (const good of [png(96, 96), lossy(96, 96), lossless(96, 96), extended(96, 96), extended(128, 1, 0x10)]) {
    assert.match(cleanPicture(good)?.id ?? "", /^[0-9a-f]{32}$/);
  }
  // Pictures that would unpack to something huge, and animations.
  for (const bad of [png(129, 96), png(30000, 30000), png(0, 96), lossy(96, 16383), lossless(16384, 96), extended(96, 5000), extended(96, 96, 0x02)]) {
    assert.equal(cleanPicture(bad), null);
  }
  for (const bad of [undefined, null, 5, {}, "", "https://example.com/a.png", address("svg+xml", "<svg onload=alert(1)>"), address("gif", "GIF89a"), address("png", "not a picture, whatever it says it is"), `${png(96, 96)}"onerror=x`, png(96, 96) + "A".repeat(24000)]) {
    assert.equal(cleanPicture(bad), null);
  }
});

test("a picture reaches everyone, and goes once nothing uses it", async (t) => {
  const chat = createChat();
  const server = http.createServer(express().use(chat.handlePicture));
  server.on("upgrade", chat.handleUpgrade);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => (server.close(), server.closeAllConnections()));
  const base = `127.0.0.1:${server.address().port}`;
  const get = (id) => fetch(`http://${base}${PICTURE_PATH}${id}`);
  const visitor = async () => {
    const ws = new WebSocket(`ws://${base}/chat`);
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(data)));
    await once(ws, "open");
    return {
      ws,
      say: (message) => ws.send(JSON.stringify(message)),
      // The first message that passes, waiting for it if need be.
      async next(test) {
        for (;;) {
          const at = got.findIndex(test);
          if (at >= 0) return got.splice(0, at + 1).pop();
          await once(ws, "message");
        }
      },
    };
  };
  const [sam, ana] = await Promise.all([visitor(), visitor()]);
  t.after(() => (sam.ws.terminate(), ana.ws.terminate()));

  sam.say({ type: "join", name: "Sam", picture: png(96, 96) });
  const { picture } = await sam.next((m) => m.type === "joined");
  assert.deepEqual((await ana.next((m) => m.type === "online" && m.names.length)).pictures, { Sam: picture });
  const image = await get(picture);
  assert.deepEqual([image.status, image.headers.get("content-type"), image.headers.get("x-content-type-options")], [200, "image/png", "nosniff"]);
  assert.equal(address("png", Buffer.from(await image.arrayBuffer())), png(96, 96));

  sam.say({ type: "say", room: "general", text: "hi" });
  assert.equal((await ana.next((m) => m.type === "msg")).picture, picture);

  // A new picture: the old one stays for the message sent with it.
  sam.say({ type: "join", name: "Sam", picture: png(64, 64) });
  const second = (await sam.next((m) => m.type === "joined")).picture;
  assert.notEqual(second, picture);
  assert.deepEqual([(await get(picture)).status, (await get(second)).status], [200, 200]);

  // Without one, or with a bad one: still in the chat, and the unused picture is gone.
  sam.say({ type: "join", name: "Sam", picture: png(9999, 9999) });
  assert.equal((await sam.next((m) => m.type === "joined")).picture, null);
  assert.deepEqual((await sam.next((m) => m.type === "online")).pictures, {});
  assert.equal((await get(second)).status, 404);
  assert.equal((await get(picture)).status, 200);
});
