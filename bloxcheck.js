// Can this server's network carry Roblox gameplay? Game servers speak QUIC on high UDP ports
// (49152 and up), which a host or a school can block while the web still works. bloxrelay.js uses
// these checks for /blox-relay/status and to say why a game server didn't answer.
import { randomBytes, randomFillSync } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";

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
const siteAnswers = (packet, port, name) => lookup(name, { family: 4 }).then(({ address }) => udpAnswers(packet, port, address), () => false);

// A DNS query for roblox.com (A record), to 1.1.1.1.
const DNS_QUERY = Buffer.concat([
  Buffer.from([0x13, 0x37, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 6]),
  Buffer.from("roblox"),
  Buffer.from([3]),
  Buffer.from("com"),
  Buffer.from([0, 0, 1, 0, 1]),
]);
export const udpGetsOut = () => udpAnswers(DNS_QUERY, 53, "1.1.1.1");

// A QUIC Initial-sized packet with an unused version: any QUIC server answers it with a Version
// Negotiation packet (RFC 9000 6.1), so an answer shows that QUIC gets out of here and back.
function quicProbe() {
  const packet = Buffer.alloc(1200);
  packet[0] = 0xc0;
  packet.writeUInt32BE(0x1a2a3a4a, 1);
  packet[5] = 8;
  randomFillSync(packet, 6, 8);
  packet[14] = 8;
  randomFillSync(packet, 15, 8);
  return packet;
}
// Sites known to serve HTTP/3; QUIC "gets out" when either answers the probe.
export const QUIC_SITES = ["cloudflare.com", "www.google.com"];
export const quicGetsOut = async () => (await Promise.all(QUIC_SITES.map((name) => siteAnswers(quicProbe(), 443, name)))).some(Boolean);

// Any STUN server answers a binding request (RFC 5389), and Google's listens on a high port.
const HIGH_PORT = { host: "stun.l.google.com", port: 19302 };
const stunRequest = () => Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), randomBytes(12)]);
export const highPortGetsOut = () => siteAnswers(stunRequest(), HIGH_PORT.port, HIGH_PORT.host);

// The IPv4 address a STUN server saw (XOR-MAPPED-ADDRESS, RFC 5389 15.2) in its answer to
// request, or null.
export function stunMappedAddress(answer, request) {
  if (!answer || answer.length < 20 || answer.readUInt16BE(0) !== 0x0101 || !answer.subarray(4, 20).equals(request.subarray(4, 20))) return null;
  for (let at = 20; at + 4 <= answer.length; ) {
    const type = answer.readUInt16BE(at);
    const length = answer.readUInt16BE(at + 2);
    const value = answer.subarray(at + 4, at + 4 + length);
    if (type === 0x0020 && length >= 8 && value.length >= 8 && value[1] === 1) return [...value.subarray(4, 8)].map((b, i) => b ^ request[4 + i]).join(".");
    at += 4 + length + ((4 - (length % 4)) % 4);
  }
  return null;
}

// Which public addresses this server's traffic leaves from: by TCP, as the join request does over
// Wisp, and by UDP, as the relay's game connection does.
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

// After a silent handshake: does the game server's address answer a bare QUIC probe, and does QUIC
// reach anything at all from here? Tells a blocked host from a game server that isn't there.
export async function silenceReport(address, port) {
  const [game, quic, high, { tcp, udp }] = await Promise.all([udpAnswers(quicProbe(), port, address), quicGetsOut(), highPortGetsOut(), egressAddresses()]);
  const said = (answered) => (answered ? "answered" : "didn't answer");
  const differ = tcp.length && udp.length && (tcp.length > 1 || udp.length > 1 || tcp[0] !== udp[0]);
  return (
    ` QUIC test: the game server's address (${address}:${port}) ${said(game)}; ${QUIC_SITES.join(" or ")} ${said(quic)};` +
    ` UDP to a high port (${HIGH_PORT.host}:${HIGH_PORT.port}) ${said(high)}.` +
    ` This server's addresses: TCP ${tcp.join(", ") || "unknown"}; UDP ${udp.join(", ") || "unknown"}${differ ? " (they differ)" : ""}.`
  );
}
