import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBloxHandler } from "./blox.js";

test("engine-<mode>~<relay>/ serves the engine with that relay server, and only a wss:// (or local ws://) one", async (t) => {
  const engine = mkdtempSync(join(tmpdir(), "blox-engine-"));
  writeFileSync(join(engine, "WebClient.js"), "ENGINE();");
  writeFileSync(join(engine, "WasmPlayer.js"), "PLAYER();");
  const handle = createBloxHandler({ host: new URL("./webblox", import.meta.url).pathname, engine, epoxy: "/dev/null" });
  const server = http.createServer((req, res) => handle(req, res, () => res.writeHead(418).end()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/blox/`;
  const get = async (path) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.text() };
  };
  const relay = (address) => Buffer.from(address).toString("base64url");

  const plain = await get("engine-auto/WebClient.js");
  assert.equal(plain.status, 200);
  assert.match(plain.body, /^globalThis.__potassiumRelayMode = "auto";\n/);
  assert.doesNotMatch(plain.body, /^globalThis.__potassiumRelayServer/m);

  const named = await get(`engine-relay~${relay("wss://relay.example.com/blox-relay")}/WebClient.js`);
  assert.equal(named.status, 200);
  assert.match(named.body, /__potassiumRelayMode = "relay";\nglobalThis.__potassiumRelayServer = "wss:\/\/relay.example.com\/blox-relay";\n/);
  assert.match(named.body, /ENGINE\(\);$/);

  assert.equal((await get(`engine-auto~${relay("wss://relay.example.com/blox-relay")}/WasmPlayer.js`)).body, "PLAYER();");
  assert.equal((await get(`engine-auto~${relay("ws://localhost:8787/blox-relay")}/WebClient.js`)).status, 200);
  for (const bad of ["https://relay.example.com/", "wss://user:pass@relay.example.com/", "ws://relay.example.com/blox-relay", "not a url"]) {
    assert.equal((await get(`engine-auto~${relay(bad)}/WebClient.js`)).status, 404, bad);
  }
});
