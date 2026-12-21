// /blox-relay: carries Roblox gameplay through this server, when a game can't reach
// Roblox's game servers itself, or always with Settings > Roblox > "Route gameplay
// through Potassium" on.
//
// The Roblox engine talks to its game servers (*.qdmux.roblox.com) over WebTransport,
// which networks that block Roblox also block. The Roblox page swaps in a stand-in
// WebTransport (webblox/relay.js) that, when it relays, sends everything over one
// WebSocket to this route. Here a real WebTransport client opens the connection to
// Roblox and the two are joined.
//
// Messages on the WebSocket:
//   text   {"t":"open","url":…,"hashes":[base64…]}   browser -> server, first message
//          {"t":"close","code":n,"reason":…}          browser -> server
//          {"t":"ready","maxDatagramSize":n}          server -> browser
//          {"t":"closed","code":n,"reason":…}         server -> browser
//          {"t":"error","message":…}                  server -> browser
//   binary [type u8][stream id u32 big-endian][payload]
//          1 datagram  2 open send stream  3 stream data  4 stream end
//          5 stream reset (payload: error code u32)  6 incoming stream opened
//          7 stop reading an incoming stream
import { randomBytes, randomFillSync } from "node:crypto";
import { createSocket } from "node:dgram";
import { setDefaultResultOrder } from "node:dns";
import { lookup } from "node:dns/promises";
import { WebSocketServer } from "ws";

export const RELAY_PATH = "/blox-relay";

// Only Roblox's game servers. BLOX_RELAY_TEST_HOSTS (comma-separated host names)
// adds hosts for local testing only; leave it unset when hosting.
const TEST_HOSTS = new Set(
  String(process.env.BLOX_RELAY_TEST_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);
const MAX_SESSIONS = Number(process.env.BLOX_RELAY_MAX_SESSIONS) || 40;
const MAX_FRAME = 1 << 20;
const DATAGRAM_DROP_AT = 512 * 1024; // queued bytes on the WebSocket before datagrams are dropped
const STREAM_PAUSE_AT = 4 * 1024 * 1024; // queued bytes before stream reading waits

// The library looks game servers up with a plain lookup, which can hand it an IPv6 address
// when the name has one; hosts like Render send no IPv6, so the handshake would go nowhere.
setDefaultResultOrder("ipv4first");

const T = { DATAGRAM: 1, OPEN: 2, DATA: 3, FIN: 4, RESET: 5, INCOMING: 6, STOP: 7 };

let library = null;
// Hosts whose certificate the library just rejected. Every handshake failure reads
// "Opening handshake failed.", so this and the timing let whyNot() say which it was.
const badCert = new Set();
async function loadLibrary() {
  if (!library) {
    library = import("@fails-components/webtransport").then(async (mod) => {
      await mod.quicheLoaded;
      // The native code looks this check up on globalThis each time it verifies a certificate.
      const check = globalThis.FAILSVerifyProof;
      if (typeof check === "function") {
        globalThis.FAILSVerifyProof = (obj) => {
          const ok = check(obj);
          if (!ok) badCert.add(obj.hostname);
          return ok;
        };
      }
      return mod;
    });
    library.catch(() => {
      library = null;
    });
  }
  return library;
}

function allowed(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".qdmux.roblox.com") || TEST_HOSTS.has(host)) return url;
  return null;
}

// The library waits 8 s for the QUIC handshake, then 2 s for WebTransport support.
function whyNot(host, ms, error) {
  const after = `(after ${(ms / 1000).toFixed(1)} s)`;
  if (badCert.delete(host)) return `The game server's certificate didn't pass this server's check ${after}.`;
  if (ms >= 7500) return `The game server didn't answer this server ${after}.`;
  return `The game server turned the connection down: ${error?.message || "no reason given"} ${after}`;
}

// After a silent handshake: does the game server's address answer a bare QUIC probe,
// and does QUIC reach anything at all from here? Tells a blocked host from a refused ticket.
async function probeReport(address, port) {
  const [game, any, high, egress] = await Promise.all([
    udpAnswers(quicProbe(), port, address),
    quicGetsOut(),
    highPortGetsOut(),
    egressAddresses(),
  ]);
  return ` QUIC test: the game server's address (${address}:${port}) ${game ? "answered" : "didn't answer"}; ${QUIC_SITES.join(" or ")} ${any ? "answered" : "didn't answer"}; UDP to a high port (${HIGH_PORT.host}:${HIGH_PORT.port}) ${high ? "answered" : "didn't answer"}.${describeEgress(egress)}`;
}

function frame(type, id, payload) {
  const body = payload ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength) : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = type;
  out.writeUInt32BE(id >>> 0, 1);
  body.copy(out, 5);
  return out;
}

let active = 0;

function relaySession(ws) {
  let wt = null;
  let opened = false;
  let done = false;
  let counted = false;
  let nextIncoming = 1; // server-opened streams: odd ids
  const sendStreams = new Map(); // id -> { writer, chain }
  const incoming = new Map(); // id -> reader
  let datagramWriter = null;

  const sendJSON = (value) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
  };
  const sendBin = (buf) => {
    if (ws.readyState === ws.OPEN) ws.send(buf);
  };
  const waitForRoom = async () => {
    while (ws.readyState === ws.OPEN && ws.bufferedAmount > STREAM_PAUSE_AT) {
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  function finish(code, reason, error) {
    if (done) return;
    done = true;
    if (counted) {
      counted = false;
      active--;
    }
    // our own messages, with the QUIC test and addresses at the end: keep them whole
    if (error) sendJSON({ t: "error", message: String(error).slice(0, 1000) });
    else sendJSON({ t: "closed", code: code >>> 0, reason: String(reason || "").slice(0, 200) });
    try {
      wt?.close({ closeCode: 0, reason: "" });
    } catch {}
    try {
      ws.close(1000);
    } catch {}
  }

  async function pumpDatagrams() {
    const reader = wt.datagrams.readable.getReader();
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end || done) return;
        // Datagrams are allowed to get lost; drop them rather than build a backlog.
        if (ws.bufferedAmount < DATAGRAM_DROP_AT) sendBin(frame(T.DATAGRAM, 0, value));
      }
    } catch {}
  }

  async function pumpIncoming() {
    const streams = wt.incomingUnidirectionalStreams.getReader();
    try {
      for (;;) {
        const { value: readable, done: end } = await streams.read();
        if (end || done) return;
        const id = nextIncoming;
        nextIncoming += 2;
        const reader = readable.getReader();
        incoming.set(id, reader);
        sendBin(frame(T.INCOMING, id));
        (async () => {
          try {
            for (;;) {
              await waitForRoom();
              const { value, done: fin } = await reader.read();
              if (done) return;
              if (fin) {
                sendBin(frame(T.FIN, id));
                break;
              }
              for (let at = 0; at < value.byteLength; at += 65536) sendBin(frame(T.DATA, id, value.subarray(at, at + 65536)));
            }
          } catch (error) {
            const code = Number.isInteger(error?.streamErrorCode) ? error.streamErrorCode : 0;
            const payload = new Uint8Array(4);
            new DataView(payload.buffer).setUint32(0, code >>> 0);
            if (!done) sendBin(frame(T.RESET, id, payload));
          } finally {
            incoming.delete(id);
          }
        })();
      }
    } catch {}
  }

  async function open(message) {
    const url = allowed(message.url);
    if (!url) return finish(0, "", "That address isn't a Roblox game server.");
    // The library's own lookup failure throws where nothing catches it (its socket has no
    // jsobj yet), which takes the whole server down, so a name that won't resolve stops here.
    let address;
    try {
      ({ address } = await lookup(url.hostname, { family: 4 }));
    } catch {
      return finish(0, "", "The game server's address doesn't resolve on this server.");
    }
    if (done) return;
    if (active >= MAX_SESSIONS) return finish(0, "", "The relay is busy. Try again in a minute.");
    active++;
    counted = true;
    let mod;
    try {
      mod = await loadLibrary();
    } catch {
      active--;
      counted = false;
      done = true;
      sendJSON({ t: "error", message: "This server can't run the gameplay relay (the WebTransport library isn't installed)." });
      return ws.close(1011);
    }
    const hashes = (Array.isArray(message.hashes) ? message.hashes : [])
      .filter((h) => typeof h === "string" && h.length <= 128)
      .map((h) => ({ algorithm: "sha-256", value: Buffer.from(h, "base64") }));
    const started = Date.now();
    try {
      wt = new mod.WebTransport(url.href, {
        ...(hashes.length ? { serverCertificateHashes: hashes } : {}),
        requireUnreliable: true,
      });
    } catch (error) {
      return finish(0, "", error?.message || error);
    }
    try {
      await wt.ready;
    } catch (error) {
      wt.closed.catch(() => {});
      let why = whyNot(url.hostname, Date.now() - started, error);
      if (/didn't answer/.test(why)) why += await probeReport(address, Number(url.port) || 443);
      console.warn("[blox-relay]", url.hostname, address, why);
      return finish(0, "", why);
    }
    // Watched only once ready, so a failed handshake reports whyNot() and not the library's message.
    wt.closed.then(
      (info) => finish(info?.closeCode ?? 0, info?.reason ?? ""),
      (error) => finish(0, "", error?.message || "connection lost"),
    );
    if (done) return;
    datagramWriter = wt.datagrams.writable.getWriter();
    const size = typeof wt.datagrams.maxDatagramSize === "number" ? wt.datagrams.maxDatagramSize : 1200;
    sendJSON({ t: "ready", maxDatagramSize: size });
    pumpDatagrams();
    pumpIncoming();
  }

  function onBinary(buf) {
    if (!wt || done || buf.length < 5 || buf.length > MAX_FRAME) return;
    const type = buf[0];
    const id = buf.readUInt32BE(1);
    const payload = buf.subarray(5);
    if (type === T.DATAGRAM) {
      datagramWriter?.write(new Uint8Array(payload)).catch(() => {});
    } else if (type === T.OPEN) {
      if (id % 2 !== 0 || sendStreams.has(id)) return;
      const entry = { writer: null, chain: null };
      entry.chain = wt.createUnidirectionalStream().then((stream) => {
        entry.writer = stream.getWriter();
        return entry.writer;
      });
      entry.chain.catch(() => {});
      sendStreams.set(id, entry);
    } else if (type === T.DATA || type === T.FIN || type === T.RESET) {
      const entry = sendStreams.get(id);
      if (!entry) return;
      const bytes = new Uint8Array(payload);
      entry.chain = entry.chain
        .then(async (writer) => {
          if (type === T.DATA) await writer.write(bytes);
          else if (type === T.FIN) await writer.close();
          else await writer.abort();
          return writer;
        })
        .catch((error) => {
          if (type !== T.RESET && !done) {
            const p = new Uint8Array(4);
            sendBin(frame(T.RESET, id, p));
          }
          sendStreams.delete(id);
          throw error;
        });
      entry.chain.catch(() => {});
      if (type !== T.DATA) entry.chain.finally(() => sendStreams.delete(id)).catch(() => {});
    } else if (type === T.STOP) {
      const reader = incoming.get(id);
      if (reader) reader.cancel().catch(() => {});
    }
  }

  ws.on("message", (data, isBinary) => {
    if (isBinary) return onBinary(Buffer.isBuffer(data) ? data : Buffer.concat(data));
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message?.t === "open" && !opened) {
      opened = true;
      open(message);
    } else if (message?.t === "close") {
      finish(message.code ?? 0, message.reason ?? "");
    }
  });
  ws.on("close", () => {
    if (!done && opened && wt) finish(0, "");
    done = true;
    try {
      wt?.close({ closeCode: 0, reason: "" });
    } catch {}
  });
  ws.on("error", () => {});
  // a WebSocket that never asks for a connection is dropped
  setTimeout(() => {
    if (!opened) ws.close(1008);
  }, 15000);
}

// The first answer to a UDP packet, or null after 3 s.
function udpAsk(packet, port, host) {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const finish = (answer) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      resolve(answer);
    };
    const timer = setTimeout(() => finish(null), 3000);
    socket.on("error", () => finish(null));
    socket.on("message", (message) => finish(message));
    socket.send(packet, port, host, (error) => error && finish(null));
  });
}
const udpAnswers = (packet, port, host) => udpAsk(packet, port, host).then(Boolean);

// a DNS query for roblox.com (A record)
const DNS_QUERY = Buffer.concat([
  Buffer.from([0x13, 0x37, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 6]),
  Buffer.from("roblox"),
  Buffer.from([3]),
  Buffer.from("com"),
  Buffer.from([0, 0, 1, 0, 1]),
]);

// Sites known to serve HTTP/3; QUIC "gets out" when either answers the probe.
const QUIC_SITES = ["cloudflare.com", "www.google.com"];
async function quicGetsOut() {
  const tries = QUIC_SITES.map((host) =>
    lookup(host, { family: 4 }).then(({ address }) => udpAnswers(quicProbe(), 443, address), () => false),
  );
  return (await Promise.all(tries)).some(Boolean);
}

// Roblox's game servers listen on high UDP ports (49152 and up), which a host can block
// while DNS (53) and QUIC (443) still get out. Any STUN server answers a binding request
// (RFC 5389), and Google's listens on 19302.
const HIGH_PORT = { host: "stun.l.google.com", port: 19302 };
const stunRequest = () => Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), randomBytes(12)]);
function highPortGetsOut() {
  return lookup(HIGH_PORT.host, { family: 4 }).then(({ address }) => udpAnswers(stunRequest(), HIGH_PORT.port, address), () => false);
}

// The IPv4 address a STUN server saw (XOR-MAPPED-ADDRESS, RFC 5389 15.2) in its answer to
// request, or null.
export function stunMappedAddress(answer, request) {
  if (!answer || answer.length < 20 || answer.readUInt16BE(0) !== 0x0101 || !answer.subarray(4, 20).equals(request.subarray(4, 20))) return null;
  for (let at = 20; at + 4 <= answer.length; ) {
    const type = answer.readUInt16BE(at);
    const length = answer.readUInt16BE(at + 2);
    const value = answer.subarray(at + 4, at + 4 + length);
    if (type === 0x0020 && length >= 8 && value[1] === 1) return [...value.subarray(4, 8)].map((b, i) => b ^ request[4 + i]).join(".");
    at += 4 + length + ((4 - (length % 4)) % 4);
  }
  return null;
}

// Which public addresses this server's traffic leaves from: by TCP, as the join request
// does over Wisp, and by UDP, as the relay's game connection does. Roblox may only let a
// game connection in from the address that asked to join, so they should match.
// Shared hosting (Render's default outbound ranges) can use more than one.
const STUN_SITES = [["stun.l.google.com", 19302], ["stun.cloudflare.com", 3478]];
const TCP_SITES = [
  ["https://cloudflare.com/cdn-cgi/trace", (text) => /^ip=(.+)$/m.exec(text)?.[1]],
  ["https://api.ipify.org/", (text) => text.trim()],
];
export async function egressAddresses() {
  const udp = STUN_SITES.map(async ([host, port]) => {
    const request = stunRequest();
    try {
      const { address } = await lookup(host, { family: 4 });
      return stunMappedAddress(await udpAsk(request, port, address), request);
    } catch {
      return null;
    }
  });
  const tcp = TCP_SITES.map(([url, pick]) =>
    fetch(url, { signal: AbortSignal.timeout(4000) })
      .then((res) => res.text())
      .then((text) => (/^[\d.:a-f]{3,45}$/i.test(pick(text) ?? "") ? pick(text) : null), () => null),
  );
  const unique = async (list) => [...new Set((await Promise.all(list)).filter(Boolean))];
  return { tcp: await unique(tcp), udp: await unique(udp) };
}
const describeEgress = ({ tcp, udp }) =>
  ` This server's addresses: TCP ${tcp.join(", ") || "unknown"}; UDP ${udp.join(", ") || "unknown"}${
    tcp.length && udp.length && (tcp.length > 1 || udp.length > 1 || tcp[0] !== udp[0]) ? " (they differ)" : ""
  }.`;

// The same question asked through the WebTransport library: cloudflare.com speaks HTTP/3 but not
// WebTransport, so the session fails either way, but well before the 8 s handshake timeout
// when the library's QUIC packets get answers.
async function libraryGetsAnswers() {
  try {
    const mod = await loadLibrary();
    await lookup(QUIC_SITES[0]);
    const started = Date.now();
    const wt = new mod.WebTransport(`https://${QUIC_SITES[0]}/`, { requireUnreliable: true });
    wt.closed.catch(() => {});
    try {
      await wt.ready;
      wt.close();
      return true;
    } catch {
      return Date.now() - started < 7500;
    }
  } catch {
    return false;
  }
}

// A QUIC Initial-sized packet with an unused version: any QUIC server answers it
// with a Version Negotiation packet (RFC 9000 6.1), so an answer shows that QUIC
// traffic gets out of this server and back.
export function quicProbe() {
  const packet = Buffer.alloc(1200);
  packet[0] = 0xc0;
  packet.writeUInt32BE(0x1a2a3a4a, 1);
  packet[5] = 8;
  randomFillSync(packet, 6, 8);
  packet[14] = 8;
  randomFillSync(packet, 15, 8);
  return packet;
}

// GET /blox-relay/status: can this server run the relay? Checks that the WebTransport
// library loads, that UDP works at all (a DNS lookup to 1.1.1.1) and that QUIC gets
// out (a probe to sites that serve HTTP/3), which the connection to Roblox's game servers needs.
// Settings shows the answer.
let statusCache = null;
export async function handleRelayStatus(req, res, next) {
  if (req.path !== `${RELAY_PATH}/status`) return next();
  if (!statusCache || Date.now() - statusCache.at > 60000) {
    const [lib, udp, quic, libraryQuic, highPortUdp, egress] = await Promise.all([
      loadLibrary().then(() => true, () => false),
      udpAnswers(DNS_QUERY, 53, "1.1.1.1"),
      quicGetsOut(),
      libraryGetsAnswers(),
      highPortGetsOut(),
      egressAddresses(),
    ]);
    statusCache = { at: Date.now(), body: { library: lib, udp, quic, libraryQuic, highPortUdp, egress } };
  }
  res.set("cache-control", "no-store").json(statusCache.body);
}

export function createRelay() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  wss.on("connection", relaySession);
  // Returns true when it took the upgrade request.
  return function handleRelayUpgrade(req, socket, head) {
    const path = (req.url || "").split("?")[0];
    if (path !== RELAY_PATH) return false;
    // Only pages from this site may open the relay.
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin) {
      try {
        if (new URL(origin).host !== host) {
          socket.destroy();
          return true;
        }
      } catch {
        socket.destroy();
        return true;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    return true;
  };
}
