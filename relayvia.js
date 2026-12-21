// Potassium: /relay-via/<host>/… passes a relay server's traffic (Settings > Roblox > Relay
// server) through this server, for networks that block the relay server's address (school
// filters block the free tunnel domains) but not this site. Roblox still sees the relay
// server's connection; this server only carries the WebSockets. Only a relay's endpoints are
// passed on: its Wisp server (/wisp/), its gameplay relay (/blox-relay) and its status.
import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { WebSocket, WebSocketServer } from "ws";

export const VIA_PREFIX = "/relay-via/";
const ENDPOINTS = new Set(["wisp/", "blox-relay", "blox-relay/status"]);
const MAX_FRAME = 16 * 1024 * 1024;
const PAUSE_AT = 4 * 1024 * 1024; // queued bytes on one side before reading the other side waits
const MAX_STATUS = 64 * 1024;
// Plain http/ws, any port and private addresses for these host names, for tests (as in bloxrelay.js).
const TEST_HOSTS = new Set(
  String(process.env.BLOX_RELAY_TEST_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);

// Public addresses only, so a made-up host name can't reach this server's own network.
const PRIVATE = new BlockList();
for (const [address, bits, type = "ipv4"] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["::", 127, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
]) {
  PRIVATE.addSubnet(address, bits, type);
}
export function isPublic(address) {
  const type = isIP(address) === 6 ? "ipv6" : "ipv4";
  return !PRIVATE.check(address, type);
}
function publicLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const usable = addresses.filter((a) => isPublic(a.address));
    if (!usable.length) return callback(Object.assign(new Error(`${hostname} has no public address`), { code: "ENOTFOUND" }));
    if (options.all) callback(null, usable);
    else callback(null, usable[0].address, usable[0].family);
  });
}

// "/relay-via/<host>/<endpoint>" → where to send it, or null. A public host name on 443
// (a test host may give a port).
export function viaTarget(url) {
  const match = /^\/relay-via\/([a-z0-9.-]+(?::\d{1,5})?)\/([^?#]*)/i.exec(url || "");
  if (!match || !ENDPOINTS.has(match[2])) return null;
  const host = match[1].toLowerCase();
  const name = host.replace(/:\d+$/, "");
  const test = TEST_HOSTS.has(name);
  if (!test && (host !== name || isIP(name) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name))) return null;
  return { host, name, port: host === name ? undefined : Number(host.slice(name.length + 1)), test, path: `/${match[2]}` };
}

// One WebSocket's messages to the other and back, keeping message boundaries and pausing a
// side while the other has too much queued.
function join(a, b) {
  for (const [from, to] of [[a, b], [b, a]]) {
    from.on("message", (data, isBinary) => {
      if (to.readyState !== WebSocket.OPEN) return;
      to.send(data, { binary: isBinary }, () => {
        if (from.isPaused && to.bufferedAmount < PAUSE_AT) from.resume();
      });
      if (to.bufferedAmount >= PAUSE_AT) from.pause();
    });
    from.on("close", () => to.close());
    from.on("error", () => to.terminate());
  }
}

export function createRelayVia() {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_FRAME,
    handleProtocols: (protocols, req) => req.viaProtocol || false,
  });
  // Returns true when it took the upgrade request.
  return function handleRelayViaUpgrade(req, socket, head) {
    if (!(req.url || "").startsWith(VIA_PREFIX)) return false;
    const target = viaTarget(req.url);
    if (!target || target.path === "/blox-relay/status") {
      socket.destroy();
      return true;
    }
    // Wisp picks its version by subprotocol, so the browser's offer goes on and the relay's pick comes back.
    const protocols = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const upstream = new WebSocket(`${target.test ? "ws" : "wss"}://${target.host}${target.path}`, protocols, {
      lookup: target.test ? undefined : publicLookup,
      perMessageDeflate: false,
      maxPayload: MAX_FRAME,
      handshakeTimeout: 15000,
      origin: req.headers.origin, // the relay passes it to the game server
    });
    const giveUp = () => socket.destroy();
    upstream.once("error", giveUp);
    socket.once("close", () => {
      if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    });
    upstream.once("open", () => {
      upstream.off("error", giveUp);
      if (socket.destroyed) return upstream.terminate();
      req.viaProtocol = upstream.protocol || false;
      wss.handleUpgrade(req, socket, head, (client) => join(client, upstream));
    });
    return true;
  };
}

// GET /relay-via/<host>/blox-relay/status: that relay's status, for Settings > Test.
export function handleRelayViaStatus(req, res, next) {
  if (!req.path.startsWith(VIA_PREFIX)) return next();
  const target = viaTarget(req.originalUrl);
  if (req.method !== "GET" || target?.path !== "/blox-relay/status") return res.status(404).end();
  const failed = () => {
    if (!res.headersSent) res.status(502).set("cache-control", "no-store").end();
    else res.destroy();
  };
  const ask = (target.test ? http : https).get(
    {
      host: target.name,
      port: target.port,
      path: target.path,
      headers: { accept: "application/json" },
      lookup: target.test ? undefined : publicLookup,
      timeout: 20000,
    },
    (answer) => {
      if (answer.statusCode !== 200) {
        answer.resume();
        return failed();
      }
      let size = 0;
      res.status(200).set({ "content-type": "application/json", "cache-control": "no-store" });
      answer.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_STATUS) return answer.destroy();
        res.write(chunk);
      });
      answer.on("end", () => res.end());
      answer.on("error", failed);
    },
  );
  ask.on("timeout", () => ask.destroy(new Error("timed out")));
  ask.on("error", failed);
}
