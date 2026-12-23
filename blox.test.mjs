// node --test: what /blox/ serves (blox.js)
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createBloxHandler } from "./blox.js";

const engine = mkdtempSync(join(tmpdir(), "blox-engine-"));
const source = "https://setup.rbxcdn.com/webclient/version-0123456789abcdef-RobloxWebClient";
for (const [name, body] of Object.entries({
  "WebClient.js": "ENGINE();",
  "WasmPlayer.js": "PLAYER();",
  "WebClient.wasm": "wasm",
  "WebClient.wasm.gz": gzipSync("wasm"),
  "version.json": JSON.stringify({ source, complete: true }),
})) writeFileSync(join(engine, name), body);
writeFileSync(join(engine, "..", "blox-secret.txt"), "secret");

const handle = createBloxHandler({ host: new URL("./webblox", import.meta.url).pathname, engine, epoxy: new URL(import.meta.url).pathname });
const server = http.createServer((req, res) => handle(req, res, () => res.writeHead(418).end()));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
test.after(() => server.close());
const port = server.address().port;
const get = (path, options) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", ...options });
const relay = (address) => Buffer.from(address).toString("base64url");

test("the page and its scripts are served cross-origin isolated", async () => {
  for (const name of ["", "index.html", "account.html", "host.js", "signin.js", "backend.js", "roblox.js", "host.css", "gingerbread.css", "sw.js", "epoxy.mjs", "engine/version.json"]) {
    const res = await get(`/blox/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin", name);
    assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp", name);
    await res.arrayBuffer();
  }
  assert.equal((await (await get("/blox/engine/version.json")).json()).complete, true); // the Roblox tab asks for this
  const moved = await get("/blox?placeId=5");
  assert.deepEqual([moved.status, moved.headers.get("location")], [308, "/blox/?placeId=5"]);
  assert.equal((await get("/blox/", { method: "POST" })).status, 405);
  assert.equal((await get("/elsewhere")).status, 418);
});

test("engine files revalidate and go out gzipped", async () => {
  const wasm = await get("/blox/engine/WebClient.wasm");
  assert.equal(wasm.headers.get("content-encoding"), "gzip");
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  assert.equal(await wasm.text(), "wasm");
  const again = await get("/blox/engine/WebClient.wasm", { headers: { "if-modified-since": wasm.headers.get("last-modified") } });
  assert.equal(again.status, 304);
  assert.equal((await get("/blox/engine/WebClient.wasm", { method: "HEAD" })).status, 200);
  for (const name of ["WebClient.wasm.br", "WebClient.wasm.gz"]) assert.equal((await get(`/blox/engine-auto/${name}`)).status, 404, name);
});

test("engine-auto puts the relay in front of WebClient.js only", async () => {
  const text = async (path) => (await get(path)).text();
  assert.equal(await text("/blox/engine/WebClient.js"), "ENGINE();");
  assert.equal(await text("/blox/engine-auto/WasmPlayer.js"), "PLAYER();");
  const relayed = await text("/blox/engine-auto/WebClient.js");
  assert.match(relayed, /globalThis\.WebTransport = GameTransport;[^]*ENGINE\(\);$/);
  assert.doesNotMatch(relayed, /^globalThis.__potassiumRelayServer/);
});

test("engine-auto~<relay> names a relay server, and only a wss:// (or local ws://) one", async () => {
  const at = (address, file = "WebClient.js") => get(`/blox/engine-auto~${relay(address)}/${file}`);
  const named = await (await at("wss://relay.example.com/blox-relay")).text();
  assert.match(named, /^globalThis.__potassiumRelayServer = "wss:\/\/relay.example.com\/blox-relay";\n/);
  assert.match(named, /ENGINE\(\);$/);
  assert.equal(await (await at("wss://relay.example.com/blox-relay", "WasmPlayer.js")).text(), "PLAYER();");
  assert.equal((await at("ws://localhost:8787/blox-relay")).status, 200);
  for (const bad of ["https://relay.example.com/", "wss://user:pass@relay.example.com/", "ws://relay.example.com/blox-relay", "not a url"]) {
    assert.equal((await at(bad)).status, 404, bad);
  }
});

test("a file missing from disk comes from the engine's own CDN folder", async (t) => {
  const real = globalThis.fetch;
  const asked = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    if (!String(url).startsWith("https://")) return real(url, options);
    asked.push(url);
    return Promise.resolve(new Response(url.endsWith("gone.png") ? "no" : "font", { status: url.endsWith("gone.png") ? 403 : 200 }));
  });
  const font = await get("/blox/engine-auto/content/fonts/A%20B.ttf");
  assert.deepEqual([font.status, font.headers.get("content-type"), await font.text()], [200, "font/ttf", "font"]);
  assert.equal((await get("/blox/engine/content/gone.png")).status, 404);
  assert.deepEqual(asked, [`${source}/content/fonts/A%20B.ttf`, `${source}/content/gone.png`]);
});

test("odd addresses get an answer, never a file outside the engine and never a crash", async () => {
  const raw = (path) =>
    new Promise((resolve, reject) => {
      let answer = "";
      const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`));
      socket.on("data", (chunk) => (answer += chunk)).on("end", () => resolve(answer)).on("error", reject);
    });
  for (const path of ["/blox/engine/../../blox-secret.txt", "/blox/engine/%2e%2e/blox-secret.txt", "/blox/engine/..%2fblox-secret.txt", "/blox/engine//etc/passwd", "/blox/%", "/blox/relay.js", "/blox/engine/"]) {
    assert.match(await raw(path), /^HTTP\/1.1 404 /, path);
  }
  assert.match(await raw("//"), /^HTTP\/1.1 418 /); // new URL() throws on this one
});
