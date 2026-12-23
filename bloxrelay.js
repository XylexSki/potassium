// /blox-relay: carries Roblox gameplay through this server. The engine reaches its game servers
// (*.qdmux.roblox.com) over WebTransport, which runs on UDP, and networks that block Roblox block
// that too. The page's stand-in WebTransport (webblox/relay.js) sends everything over one
// WebSocket to here, where a real WebTransport client opens the connection to Roblox. The same
// design as ytsodacan/webblox's wt-relay.mjs, with limits on where it connects and how much it
// queues, and a reason for every failure.
//
// Messages on the WebSocket. Home relays (home-relay.mjs) run their own copy of this file, so
// change these only in ways an older copy still understands.
//   text   {"t":"open","url":…,"hashes":[base64…]}   browser -> server, first message
//          {"t":"close","code":n,"reason":…}          browser -> server
//          {"t":"ready","maxDatagramSize":n}          server -> browser
//          {"t":"closed","code":n,"reason":…}         server -> browser
//          {"t":"error","message":…}                  server -> browser
//   binary [type u8][stream id u32 big-endian][payload], types in T. The browser's streams have
//          even ids, Roblox's odd ones. A RESET's payload is its error code (u32).
import { setDefaultResultOrder } from "node:dns";
import { lookup } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { egressAddresses, highPortGetsOut, QUIC_SITES, quicGetsOut, silenceReport, udpGetsOut } from "./bloxcheck.js";

export const RELAY_PATH = "/blox-relay";
const T = { DATAGRAM: 1, OPEN: 2, DATA: 3, FIN: 4, RESET: 5, INCOMING: 6, STOP: 7 };

// Only Roblox's game servers. BLOX_RELAY_TEST_HOSTS (comma-separated host names) adds hosts for
// local testing only; leave it unset when hosting.
const TEST_HOSTS = new Set(
  String(process.env.BLOX_RELAY_TEST_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);
const MAX_SESSIONS = Number(process.env.BLOX_RELAY_MAX_SESSIONS) || 40;
const MAX_FRAME = 1 << 20;
const DATAGRAM_DROP_AT = 512 * 1024; // queued bytes to the browser before datagrams are dropped
const PAUSE_AT = 4 * 1024 * 1024; // queued bytes either way before the other side waits
const SILENT_MS = 8000; // how long a game server gets to answer

// The library looks game servers up with a plain lookup, which can hand it an IPv6 address when
// the name has one; hosts like Render send no IPv6, so the handshake would go nowhere.
setDefaultResultOrder("ipv4first");

// ---- The WebTransport library -----------------------------------------------------

let library = null;
export function loadLibrary() {
  library ??= import("quico").then(({ WebTransport }) => {
    // Keeps the answer's headers, which the library drops when a session is refused.
    class GameConnection extends WebTransport {
      _setupH3Handlers() {
        super._setupH3Handlers();
        this._h3.on("http_headers", (stream, headers) => (this.answer ??= headers));
      }
    }
    return { GameConnection };
  });
  library.catch(() => {
    library = null;
  });
  return library;
}

// How far a failed connection got and what the game server said. quico keeps these to itself (_quic
// is set once the QUIC handshake is done, _h3 right after), so package.json pins its version.
function whyNot(game, ms, error) {
  // Milliseconds tell an answer from Roblox (a round trip) from a failure on this computer.
  const after = ms < 1000 ? `(after ${ms} ms)` : `(after ${(ms / 1000).toFixed(1)} s)`;
  if (!error) return game._quic ? `The game server accepted the QUIC connection, but didn't answer the request for a game session ${after}.` : `The game server didn't answer this server ${after}.`;
  const close = game?._quic?.context?.peer_close;
  const said = close ? ` (it closed the connection with code ${close.error}${close.reason ? `, ${String(close.reason).slice(0, 200)}` : ""})` : "";
  const headers = Object.entries(game?.answer ?? {}).filter(([name]) => name[0] !== ":").map(([name, value]) => `${name}: ${value}`).join("; ").slice(0, 300);
  return `Connecting to the game server failed: ${error.message || "no reason given"}${headers && ` [${headers}]`}${said} ${after}.`;
}

// ---- One player's connection --------------------------------------------------------

function gameServer(raw) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  const allowed = url.hostname.endsWith(".qdmux.roblox.com") || TEST_HOSTS.has(url.hostname);
  return url.protocol === "https:" && allowed ? url : null;
}

function frame(type, id, payload = new Uint8Array(0)) {
  const out = Buffer.allocUnsafe(5 + payload.byteLength);
  out[0] = type;
  out.writeUInt32BE(id, 1);
  out.set(payload, 5);
  return out;
}
function errorCode(code) {
  const out = Buffer.alloc(4);
  if (Number.isInteger(code)) out.writeUInt32BE(code >>> 0);
  return out;
}

let active = 0;

function relaySession(ws) {
  let game = null; // the WebTransport connection to Roblox
  let state = "new"; // new, asked (for a game server), open, done
  let counted = false;
  let queued = 0; // bytes from the browser that Roblox hasn't taken yet
  const outgoing = new Map(); // browser's stream id -> promise of its writer, after its last write
  const incoming = new Map(); // Roblox's stream id -> its reader

  const send = (data) => {
    if (ws.readyState === ws.OPEN) ws.send(data);
  };
  const browserHasRoom = async () => {
    while (ws.readyState === ws.OPEN && ws.bufferedAmount > PAUSE_AT) await sleep(15);
  };

  // Ends both sides once: tells the browser why, and Roblox what the browser said on leaving.
  function finish(message, leaving = {}) {
    if (state === "done") return;
    state = "done";
    if (counted) active--;
    send(JSON.stringify(message));
    try {
      game?.close({ closeCode: leaving.code >>> 0, reason: String(leaving.reason ?? "").slice(0, 200) });
    } catch {}
    ws.close(1000);
  }
  const fail = (text) => finish({ t: "error", message: String(text).slice(0, 1000) });
  const closed = (code, reason) => finish({ t: "closed", code: code >>> 0, reason: String(reason ?? "").slice(0, 200) }, { code, reason });

  async function pumpStream(id, stream) {
    const reader = stream.getReader();
    incoming.set(id, reader);
    send(frame(T.INCOMING, id));
    try {
      for (;;) {
        await browserHasRoom();
        const { value, done } = await reader.read();
        if (done) return send(frame(T.FIN, id));
        for (let at = 0; at < value.byteLength; at += 65536) send(frame(T.DATA, id, value.subarray(at, at + 65536)));
      }
    } catch (error) {
      if (state !== "done") send(frame(T.RESET, id, errorCode(error?.streamErrorCode)));
    } finally {
      incoming.delete(id);
    }
  }

  async function pumpStreams() {
    let id = 1;
    for await (const stream of game.incomingUnidirectionalStreams) {
      pumpStream(id, stream);
      id += 2;
    }
  }

  async function open({ url: raw, hashes }) {
    const url = gameServer(raw);
    if (!url) return fail("That address isn't a Roblox game server.");
    const found = await lookup(url.hostname, { family: 4 }).catch(() => null);
    if (!found) return fail("The game server's address doesn't resolve on this server.");
    if (state === "done") return;
    if (active >= MAX_SESSIONS) return fail("The relay is busy. Try again in a minute.");
    active++;
    counted = true;
    const mod = await loadLibrary().catch(() => null);
    if (!mod) return fail("This server can't run the gameplay relay (the WebTransport library isn't installed).");
    if (state === "done") return;
    const serverCertificateHashes = (Array.isArray(hashes) ? hashes : [])
      .filter((h) => typeof h === "string" && h.length <= 128)
      .map((h) => ({ algorithm: "sha-256", value: Buffer.from(h, "base64") }));
    const started = Date.now();
    let answered = false;
    let error;
    try {
      game = new mod.GameConnection(url.href, {
        ...(serverCertificateHashes.length ? { serverCertificateHashes } : {}),
        requireUnreliable: true,
        // What Roblox's web client sends, as the join did (webblox/backend.js). With this
        // site's own origin a game server answered HTTP 403.
        origin: "https://play.roblox.com",
        headers: { "sec-webtransport-http3-draft02": "1" },
      });
      game.closed.catch(() => {});
      // Datagrams are allowed to get lost; drop them rather than build a backlog.
      game.on("datagram", (datagram) => ws.bufferedAmount < DATAGRAM_DROP_AT && send(frame(T.DATAGRAM, 0, datagram)));
      answered = await Promise.race([game.ready.then(() => true), sleep(SILENT_MS, false, { ref: false })]);
    } catch (e) {
      error = e;
    }
    if (state === "done") return;
    if (!answered) {
      let why = whyNot(game, Date.now() - started, error);
      if (!error && !game._quic) why += await silenceReport(found.address, Number(url.port) || 443);
      console.warn("[blox-relay]", url.hostname, found.address, why);
      return fail(why);
    }
    // Watched only once ready, so a failed handshake reports whyNot() and not the library's message.
    game.closed.then((info) => closed(info?.closeCode, info?.reason), (e) => fail(e?.message || "connection lost"));
    state = "open";
    send(JSON.stringify({ t: "ready", maxDatagramSize: game.maxDatagramSize() }));
    pumpStreams().catch(() => {});
  }

  // Runs a write to one of the browser's streams after the ones before it. The browser waits while
  // Roblox is slow to take what it already sent.
  function write(id, size, step) {
    queued += size;
    if (queued > PAUSE_AT) ws.pause();
    const next = outgoing.get(id).then(async (writer) => {
      await step(writer);
      return writer;
    });
    outgoing.set(id, next);
    next
      .catch(() => {
        if (outgoing.delete(id) && state !== "done") send(frame(T.RESET, id, errorCode()));
      })
      .finally(() => {
        queued -= size;
        if (ws.isPaused && queued <= PAUSE_AT) ws.resume();
      });
  }

  function onFrame(data) {
    if (state !== "open" || data.length < 5) return;
    const type = data[0];
    const id = data.readUInt32BE(1);
    const payload = new Uint8Array(data.subarray(5)); // the library keeps it, and ws reuses its buffers
    if (type === T.DATAGRAM) game.sendDatagram(payload);
    else if (type === T.STOP) incoming.get(id)?.cancel().catch(() => {});
    else if (type === T.OPEN) {
      if (id % 2 || outgoing.has(id)) return;
      outgoing.set(id, game.createUnidirectionalStream({ waitUntilAvailable: true }).then((stream) => stream.getWriter()));
      write(id, 0, () => {});
    } else if (outgoing.has(id)) {
      if (type === T.DATA) write(id, payload.length, (writer) => writer.write(payload));
      if (type === T.FIN) write(id, 0, (writer) => writer.close());
      if (type === T.RESET) write(id, 0, (writer) => writer.abort());
      if (type === T.FIN || type === T.RESET) outgoing.delete(id);
    }
  }

  ws.on("message", (data, isBinary) => {
    if (isBinary) return onFrame(data);
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message?.t === "open" && state === "new") {
      state = "asked";
      open(message).catch((error) => fail(error?.message || error));
    } else if (message?.t === "close") closed(message.code, message.reason);
  });
  ws.on("close", () => closed(0, ""));
  ws.on("error", () => {});
  // A WebSocket that never asks for a connection is dropped.
  setTimeout(() => {
    if (state === "new") ws.close(1008);
  }, 15000).unref();
}

export function createRelay() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  // Returns true when it took the upgrade request.
  return function handleRelayUpgrade(req, socket, head) {
    if ((req.url || "").split("?")[0] !== RELAY_PATH) return false;
    // Any site may open it (Settings > Roblox > Relay server on another Potassium): it only
    // reaches Roblox's game servers (gameServer()), so it's no open proxy.
    wss.handleUpgrade(req, socket, head, relaySession);
    return true;
  };
}

// ---- GET /blox-relay/status: can this server run the relay? ---------------------------

// QUIC through the library itself: cloudflare.com speaks HTTP/3 but not WebTransport, so the
// session fails either way, but only after the QUIC handshake when packets get answers.
async function libraryGetsAnswers() {
  try {
    const mod = await loadLibrary();
    const session = new mod.GameConnection(`https://${QUIC_SITES[0]}/`);
    session.closed.catch(() => {});
    await Promise.race([session.ready.catch(() => {}), sleep(SILENT_MS, null, { ref: false })]);
    session.close();
    return Boolean(session._quic);
  } catch {
    return false;
  }
}

let status = null;
export async function handleRelayStatus(req, res, next) {
  if (req.path !== `${RELAY_PATH}/status`) return next();
  if (!status || Date.now() - status.at > 60000) {
    const [lib, udp, quic, libraryQuic, highPortUdp, egress] = await Promise.all([
      loadLibrary().then(() => true, () => false),
      udpGetsOut(),
      quicGetsOut(),
      libraryGetsAnswers(),
      highPortGetsOut(),
      egressAddresses(),
    ]);
    // youtube: this version's Wisp server carries YouTube, for the Music tab (older home relays don't).
    status = { at: Date.now(), body: { library: lib, udp, quic, libraryQuic, highPortUdp, egress, youtube: true } };
  }
  // Read from other Potassium sites' Settings too; it holds nothing private.
  res.set({ "cache-control": "no-store", "access-control-allow-origin": "*" }).json(status.body);
}
