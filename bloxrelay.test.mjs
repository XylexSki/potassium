// node --test: gameplay through the relay, both halves together. webblox/relay.js (what the engine
// gets as WebTransport) talks to bloxrelay.js, which opens a real WebTransport connection to a
// stand-in game server on this computer, under a game server's name.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import dns from "node:dns/promises";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const GAME = "00112233445566778899aabbccddeeff-0a25024a-0402.7f000001.qdmux.roblox.com";
const realLookup = dns.lookup;
dns.lookup = (name, options) => (name === GAME ? Promise.resolve({ address: "127.0.0.1", family: 4 }) : realLookup(name, options));
syncBuiltinESMExports();

const { createRelay } = await import("./bloxrelay.js");
const mod = await import("@fails-components/webtransport").then((m) => m.quicheLoaded.then(() => m)).catch(() => null);
let cert, key;
try {
  const dir = mkdtempSync(join(tmpdir(), "blox-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "10", "-subj", "/CN=game", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  [cert, key] = ["cert.pem", "key.pem"].map((name) => readFileSync(join(dir, name), "utf8"));
} catch {}
const skip = !mod ? "the WebTransport library isn't installed" : !cert ? "openssl isn't installed" : false;

test("gameplay through the relay", { skip }, async (t) => {
  // The game server: echoes datagrams, answers each stream with its bytes on a new one.
  const game = new mod.Http3Server({ port: 0, host: "127.0.0.1", secret: "test", cert, privKey: key });
  const path = "/wt?X-Rbx-Capabilities=1";
  const sessions = game.sessionStream(path).getReader();
  game.startServer();
  await game.ready;
  t.after(() => game.stopServer());
  const joined = async () => {
    const session = (await sessions.read()).value;
    await session.ready;
    session.datagrams.readable.pipeTo(session.datagrams.writable).catch(() => {});
    (async () => {
      for await (const stream of session.incomingUnidirectionalStreams) stream.pipeTo(await session.createUnidirectionalStream()).catch(() => {});
    })().catch(() => {});
    return session;
  };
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
  Object.assign(globalThis, { WebSocket, origin, WebTransport: Native });
  const notes = [];
  const channel = new BroadcastChannel("potassium-relay");
  channel.onmessage = ({ data }) => notes.push(data);
  t.after(() => channel.close());
  const notesArrive = () => new Promise((resolve) => setTimeout(resolve, 50));
  t.mock.method(console, "warn", () => {});
  (0, eval)(readFileSync(new URL("./webblox/relay.js", import.meta.url), "utf8"));

  await t.test("datagrams and streams go both ways", async () => {
    const connection = new WebTransport(url, pinned);
    const session = await joined();
    await connection.ready;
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
    const session = await joined();
    await connection.ready;
    session.close({ closeCode: 288, reason: "server shut down" });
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
    assert.match(notes[1], /^The game server turned the connection down: .+ \(after 0\.\d s\) It refused the QUIC connection, or its certificate didn't match\.$/);
    assert.equal(notes[2], "couldn't connect, so this device tries Roblox's game server directly.");
    assert.match(notes[3], /^this device's direct try didn't connect either \(after 0\.0 s\): Opening handshake failed\.$/);
  });

  await t.test("so does one that turns the session down", async () => {
    notes.length = natives.length = 0;
    const connection = new WebTransport(url.replace("/wt", "/elsewhere"), pinned);
    await assert.rejects(connection.ready);
    assert.equal(natives.length, 1);
    await notesArrive();
    assert.match(notes[1], /^The game server turned the connection down: .+ \(after 0\.\d s\) It accepted the QUIC connection, but not the game session\.$/);
  });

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
