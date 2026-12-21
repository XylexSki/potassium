// node --test: gameplay through the relay, both halves together. webblox/relay.js (what the engine
// gets as WebTransport) talks to bloxrelay.js, which opens a real WebTransport connection to a
// stand-in game server on this computer, under a game server's name.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import dns from "node:dns";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import quico from "quico";
import { WebSocket } from "ws";

const GAME = "00112233445566778899aabbccddeeff-0a25024a-0402.7f000001.qdmux.roblox.com";
// Both lookups: the relay's own, and the library's.
const realLookup = dns.promises.lookup;
const realCallbackLookup = dns.lookup;
dns.promises.lookup = (name, options) => (name === GAME ? Promise.resolve({ address: "127.0.0.1", family: 4 }) : realLookup(name, options));
dns.lookup = (name, ...rest) => (name === GAME ? rest.at(-1)(null, "127.0.0.1", 4) : realCallbackLookup(name, ...rest));
syncBuiltinESMExports();

const { createRelay } = await import("./bloxrelay.js");
let cert, key;
try {
  const dir = mkdtempSync(join(tmpdir(), "blox-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "10", "-subj", "/CN=game", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  [cert, key] = ["cert.pem", "key.pem"].map((name) => readFileSync(join(dir, name), "utf8"));
} catch {}
const skip = !cert && "openssl isn't installed";

test("gameplay through the relay", { skip }, async (t) => {
  // The game server: takes only what a browser on the site would send, echoes datagrams, answers
  // each stream with its bytes on a new one.
  const path = "/wt?X-Rbx-Capabilities=1";
  const sessions = [];
  const game = quico.createServer({ cert, key }, (req, res) => {
    if (req.url === "/silent") return;
    if (req.url === "/closes") return latest.destroy();
    const asBrowser = req.headers[":authority"] === new URL(url).host && req.headers.origin === origin;
    if (req.url !== path || !asBrowser) return res.writeHead(asBrowser ? 404 : 403).end();
    res.writeHead(200);
    req.on("datagram", (datagram) => res.sendDatagram(datagram));
    req.on("unidirectionalStream", (stream) => stream.pipe(res.createUnidirectionalStream({ waitUntilAvailable: true })));
    sessions.push({ res, closed: new Promise((resolve) => req.on("close", () => resolve(req.closeInfo))) });
  });
  let latest = null;
  game.on("connection", (connection) => (latest = connection));
  await new Promise((resolve) => game.listen(0, "127.0.0.1", resolve));
  t.after(() => game.close());
  const url = `https://${GAME}:${game.address().port}${path}`;
  const hash = createHash("sha256").update(new X509Certificate(cert).raw).digest();
  const pinned = { serverCertificateHashes: [{ algorithm: "sha-256", value: hash }] };

  // The site, and a page on it.
  const site = http.createServer();
  const relay = createRelay();
  site.on("upgrade", (req, socket, head) => relay(req, socket, head) || socket.destroy());
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => site.close());
  const origin = `http://127.0.0.1:${site.address().port}`;
  const natives = [];
  class Native {
    constructor(address) {
      natives.push(address);
      this.closed = new Promise(() => {});
      this.ready = Promise.reject(new Error("Opening handshake failed."));
    }
  }
  // A browser sends its page's origin with every WebSocket.
  class BrowserSocket extends WebSocket {
    constructor(address) {
      super(address, { origin });
    }
  }
  Object.assign(globalThis, { WebSocket: BrowserSocket, origin, WebTransport: Native });
  const notes = [];
  const channel = new BroadcastChannel("potassium-relay");
  channel.onmessage = ({ data }) => notes.push(data);
  t.after(() => channel.close());
  const notesArrive = () => new Promise((resolve) => setTimeout(resolve, 50));
  t.mock.method(console, "warn", () => {});
  (0, eval)(readFileSync(new URL("./webblox/relay.js", import.meta.url), "utf8"));

  await t.test("datagrams and streams go both ways", async () => {
    const connection = new WebTransport(url, pinned);
    await connection.ready;
    const session = sessions.at(-1);
    assert.ok(connection.datagrams.maxDatagramSize > 0);

    const writer = connection.datagrams.createWritable().getWriter();
    const reader = connection.datagrams.readable.getReader();
    await writer.write(new TextEncoder().encode("moved"));
    assert.equal(new TextDecoder().decode((await reader.read()).value), "moved");

    const streams = connection.incomingUnidirectionalStreams.getReader();
    for (const size of [5, 3_000_000]) {
      const sent = Buffer.alloc(size, "roblox!");
      const out = (await connection.createUnidirectionalStream()).getWriter();
      out.write(sent);
      out.close();
      const back = await new Response((await streams.read()).value).arrayBuffer();
      assert.ok(sent.equals(Buffer.from(back)), `${size} bytes come back whole`);
    }

    assert.deepEqual(await connection.getStats(), { datagrams: {} });
    connection.close({ closeCode: 7, reason: "left the game" });
    assert.deepEqual(await connection.closed, { closeCode: 7, reason: "left the game" });
    const heard = await session.closed;
    assert.deepEqual([heard.closeCode, String(heard.reason)], [7, "left the game"]); // the game server hears why
    assert.deepEqual(natives, []);
  });

  await t.test("the game server closing reaches the engine", async () => {
    const connection = new WebTransport(url, pinned);
    await connection.ready;
    const session = sessions.at(-1);
    session.res.closeSession(288, "server shut down");
    const { closeCode, reason } = await connection.closed;
    assert.deepEqual([closeCode, reason], [288, "server shut down"]);
    await notesArrive();
    assert.equal(notes.at(-1), "Roblox's game server closed the connection (code 288, server shut down).");
  });

  await t.test("a game server that can't be used says why, then this device tries by itself", async () => {
    notes.length = 0;
    const wrong = { serverCertificateHashes: [{ algorithm: "sha-256", value: Buffer.alloc(32) }] };
    const connection = new WebTransport(url, wrong);
    await assert.rejects(connection.ready, /Opening handshake failed/);
    await assert.rejects(connection.closed);
    assert.deepEqual(natives, [url]);
    await notesArrive();
    assert.equal(notes[0], "connecting to Roblox's game server…");
    assert.match(notes[1], /^Connecting to the game server failed: .+ the certificate matches none of them.* \(after \d+ ms\)\.$/);
    assert.equal(notes[2], "couldn't connect, so this device tries Roblox's game server directly.");
    assert.match(notes[3], /^this device's direct try didn't connect either \(after 0\.0 s\): Opening handshake failed\.$/);
  });

  for (const [name, where, note] of [
    ["turns the session down", "/elsewhere", /^Connecting to the game server failed: .+ HTTP 404 \(after \d+ ms\)\.$/],
    ["closes the connection", "/closes", /^Connecting to the game server failed: .+ \(it closed the connection with code \d+.*\) \(after \d+ ms\)\.$/],
    ["never answers the request", "/silent", /^The game server accepted the QUIC connection, but didn't answer the request for a game session \(after 8\.\d s\)\.$/],
  ]) {
    await t.test(`so does one that ${name}`, async () => {
      notes.length = natives.length = 0;
      const connection = new WebTransport(new URL(where, url).href, pinned);
      await assert.rejects(connection.ready);
      assert.equal(natives.length, 1);
      await notesArrive();
      assert.match(notes[1], note);
    });
  }

  await t.test("anything but a game server keeps the browser's WebTransport, and the relay refuses it", async () => {
    natives.length = 0;
    const probe = new WebTransport("https://probe.roblox.com/", { requireUnreliable: true });
    assert.ok(probe instanceof Native);
    probe.ready.catch(() => {});
    assert.deepEqual(natives, ["https://probe.roblox.com/"]);

    for (const [address, error] of [
      ["https://127.0.0.1/", "That address isn't a Roblox game server."],
      ["https://qdmux.roblox.com.example.com/", "That address isn't a Roblox game server."],
      [`http://${GAME}/`, "That address isn't a Roblox game server."],
      ["https://no-such-server.qdmux.roblox.com/", "The game server's address doesn't resolve on this server."],
    ]) {
      const ws = new WebSocket(`${origin.replace("http", "ws")}/blox-relay`);
      ws.onopen = () => ws.send(JSON.stringify({ t: "open", url: address, hashes: [] }));
      const message = await new Promise((resolve) => (ws.onmessage = ({ data }) => resolve(JSON.parse(data))));
      assert.deepEqual(message, { t: "error", message: error }, address);
    }
  });
});
